import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  refuseProduction,
  removeDemoElections,
  seedDemoElections,
} from "../../scripts/seed-demo-elections";
import { schema, type Transaction } from "../../src/db";
import { contestedPositions, getElection, listElections } from "../../src/modules/elections";
import { GLOBAL } from "../../src/modules/access";
import { rolledBack } from "./db";
import { testDatabaseUrl } from "./env";
import { asApp, asOwner } from "./staff";

// The demo seed (`pnpm testing:seed-elections`, #32) against real Postgres, as the owner on the
// same connection, inside a transaction that is rolled back.

const client = new Client({ connectionString: testDatabaseUrl() });
const db = drizzle(client, { schema });
beforeAll(() => client.connect());
afterAll(() => client.end());

const WINDOW = {
  opensAt: new Date("2026-12-06T09:00:00+03:00"),
  closesAt: new Date("2026-12-06T17:00:00+03:00"),
};
const COMMITTEE = {
  userId: "test-committee-seed",
  grants: [{ role: "ELECTION_COMMITTEE_MEMBER" as const, scope: GLOBAL }],
};

async function count(tx: Transaction, table: string) {
  const { rows } = await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`,
  );
  return rows[0]!.n;
}

describe("seedDemoElections", () => {
  it("makes the two pilot elections ready for the key, with synthetic members", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const seeded = await asOwner(tx, () => seedDemoElections(client, WINDOW));
      expect(seeded).toEqual({ elections: 2, members: 24, candidates: 12 });

      const { elections } = (await listElections(tx, COMMITTEE)) as Extract<
        Awaited<ReturnType<typeof listElections>>,
        { ok: true }
      >;
      const demo = elections.filter((e) => e.title.startsWith("Demo: "));
      expect(demo.map((e) => e.title).sort()).toEqual([
        "Demo: Jerusalem HBC pilot",
        "Demo: Zion Freretown HBC pilot",
      ]);
      for (const summary of demo) {
        expect(summary).toMatchObject({ status: "NOMINATIONS_CLOSED", isPilot: true });
        const detail = await getElection(tx, COMMITTEE, summary.id);
        if (!detail.ok) throw new Error(detail.reason);
        // The HBC's twelve demo members, approved a day back, are in its frozen electorate.
        expect(detail.election.electorate).toMatchObject({ frozen: true, manual: 0 });
        expect(detail.election.electorate!.eligible).toBeGreaterThanOrEqual(12);
        const positions = detail.election.positions.map((p) => ({
          title: p.title,
          acceptedCandidates: p.candidates.filter((c) => c.status === "ACCEPTED").length,
        }));
        // D81: the three executive positions. E3: the unopposed Secretary is not on the ballot.
        expect(positions.map((p) => p.title)).toEqual(["Chairperson", "Secretary", "Treasurer"]);
        expect(contestedPositions(positions).map((p) => p.title)).toEqual([
          "Chairperson",
          "Treasurer",
        ]);
        expect(
          detail.election.positions
            .flatMap((p) => p.candidates)
            .every((c) => c.name?.startsWith("Demo Member ")),
        ).toBe(true);
      }

      await expect(asOwner(tx, () => seedDemoElections(client, WINDOW))).rejects.toThrow(
        /already there/,
      );
    });
  });

  it("is removed completely, its audit values blanked", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const before = await asOwner(tx, () => count(tx, "member"));
      const entriesBefore = await asOwner(tx, () => count(tx, "electorate_entry"));
      await asOwner(tx, () => seedDemoElections(client, WINDOW));
      expect(await asOwner(tx, () => count(tx, "electorate_entry"))).toBeGreaterThanOrEqual(
        entriesBefore + 24,
      );
      const removed = await asOwner(tx, () => removeDemoElections(client));
      expect(removed).toEqual({ elections: 2, members: 24 });
      expect(await asOwner(tx, () => count(tx, "member"))).toBe(before);
      expect(await asOwner(tx, () => count(tx, "electorate_entry"))).toBe(entriesBefore);
      const { rows } = await asOwner(tx, () =>
        tx.execute<{ action: string; after: unknown }>(
          sql`SELECT action, after FROM audit_entry
               WHERE action IN ('election.seed_demo', 'member.seed_demo', 'election.remove_demo')`,
        ),
      );
      expect(
        rows.filter((r) => r.action.endsWith("seed_demo")).every((r) => r.after === null),
      ).toBe(true);
      expect(rows.filter((r) => r.action === "election.remove_demo")).toHaveLength(2);
      // Seeding again works once removed.
      await asOwner(tx, () => seedDemoElections(client, WINDOW));
    });
  });

  it("is removed with whatever its declaration and removal left (#121)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const tables = ["online_tally", "election_turnout", "position_totals", "election_complaint"];
      const counts = () =>
        asOwner(tx, async () => {
          const n: number[] = [];
          for (const t of tables) n.push(await count(tx, t)); // one query at a time on the client
          return n;
        });
      const before = await counts();
      await asOwner(tx, () => seedDemoElections(client, WINDOW));
      // A row in each table a declared and partly removed election has, put there directly as
      // the owner: driving the demo election through its results is election-removal.test.ts's.
      await asOwner(tx, () =>
        tx.execute(sql`
          ALTER TABLE online_tally DISABLE TRIGGER online_tally_guard;
          ALTER TABLE election_complaint DISABLE TRIGGER election_complaint_guard;
          WITH p AS (SELECT p.id, p.election_id FROM position p JOIN election e ON e.id = p.election_id
                      WHERE e.title LIKE 'Demo: %' ORDER BY p.id LIMIT 1),
               t AS (INSERT INTO election_turnout (election_id, eligible, voted_online, voted_manual)
                     SELECT election_id, 12, 3, 4 FROM p),
               o AS (INSERT INTO online_tally (election_id, position_id, line, votes, entered_by_user_id)
                     SELECT election_id, id, 'ABSTAIN', 1, 'test-committee-seed' FROM p),
               k AS (INSERT INTO position_totals (position_id, election_id, paper_ballots,
                                                  paper_abstentions, paper_spoilt)
                     SELECT id, election_id, 7, 1, 0 FROM p)
          INSERT INTO election_complaint (election_id, opened_by_user_id)
          SELECT election_id, 'test-committee-seed' FROM p;
          ALTER TABLE online_tally ENABLE TRIGGER online_tally_guard;
          ALTER TABLE election_complaint ENABLE TRIGGER election_complaint_guard;`),
      );
      await asOwner(tx, () => removeDemoElections(client));
      expect(await counts()).toEqual(before);
    });
  });

  it("refuses a database that looks like production", () => {
    expect(() => refuseProduction(new URL("postgres://u@ep-x.neon.tech/ack_production"))).toThrow();
    expect(() => refuseProduction(new URL("postgres://u@prod-db.example/ack"))).toThrow();
    expect(() =>
      refuseProduction(new URL("postgres://u@ep-x.neon.tech/ack_staging")),
    ).not.toThrow();
  });
});
