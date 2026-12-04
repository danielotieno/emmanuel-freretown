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
      expect(seeded).toEqual({ elections: 2, members: 24, candidates: 20 });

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
        // E3: the unopposed Assistant Secretary is not on the ballot.
        expect(contestedPositions(positions).map((p) => p.title)).toEqual([
          "Chairperson",
          "Vice Chairperson",
          "Secretary",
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

  it("refuses a database that looks like production", () => {
    expect(() => refuseProduction(new URL("postgres://u@ep-x.neon.tech/ack_production"))).toThrow();
    expect(() => refuseProduction(new URL("postgres://u@prod-db.example/ack"))).toThrow();
    expect(() =>
      refuseProduction(new URL("postgres://u@ep-x.neon.tech/ack_staging")),
    ).not.toThrow();
  });
});
