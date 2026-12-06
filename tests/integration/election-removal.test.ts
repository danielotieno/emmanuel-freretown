import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../../src/db";
import { DAILY_JOBS } from "../../src/jobs/daily";
import { GLOBAL, type StaffRole } from "../../src/modules/access";
import {
  acceptCandidacy,
  advanceElection,
  checkIn,
  confirmKeyFingerprint,
  confirmOnlineTally,
  confirmPaperTally,
  createElection,
  createRound,
  enterOnlineTally,
  enterPaperTally,
  exportBallots,
  getElection,
  getElectionDay,
  getOnlineTally,
  getPaperTally,
  getElectionList,
  getResults,
  nominate,
  openComplaint,
  recordListCheck,
  removeDueElectionRecords,
  setPublicKey,
  settleComplaint,
  updateElection,
  type ElectionActor,
} from "../../src/modules/elections";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asOwner } from "./staff";

// Removal after the result, and complaints (#121, D51–D53, D74, database-design.md §7.10),
// against real Postgres, as app_runtime. Every person is synthetic. FWO numbers start 121 and
// phones +25470121, so they can't meet another test file's.

const db = connectTestDrizzle();

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const OFFICER = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-officer-121");
const SECOND = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-second-121");
const SUPER = actorWith(["SUPER_ADMIN"], "test-super-121");

async function asApp(tx: Transaction) {
  await tx.execute(sql`SET LOCAL ROLE app_runtime`);
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

let counter = 0;

/** An ACTIVE member of Jerusalem, approved and in the HBC since yesterday. */
async function aMember(tx: Transaction, name: string) {
  counter++;
  const n = String(counter).padStart(4, "0");
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ id: string }>(sql`
      WITH m AS (
        INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
        VALUES (${`121${n}`}, ${name}, ${`+25470121${n}`}, 'en', now() - interval '1 day')
        RETURNING id)
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
      SELECT m.id, (SELECT id FROM hbc WHERE name = 'Jerusalem'), now() - interval '1 day' FROM m
      RETURNING member_id AS id`),
  );
  return rows[0]!.id;
}

async function versionOf(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ version: number }>(
    sql`SELECT version FROM election WHERE id = ${electionId}`,
  );
  return rows[0]!.version;
}

async function advance(tx: Transaction, electionId: string, to: string, actor = OFFICER) {
  // D58: an HBC or department election closes nominations only after its list check.
  if (to === "NOMINATIONS_CLOSED") await recordTestListCheck(tx, electionId);
  return advanceElection(tx, actor, {
    electionId,
    version: await versionOf(tx, electionId),
    to: to as never,
  });
}

async function sqlState(tx: Transaction, run: () => Promise<unknown>): Promise<string | null> {
  try {
    await tx.transaction(async () => {
      await run();
    });
    return null;
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    return (error as { code?: string }).code ?? cause?.code ?? "unknown";
  }
}

/** How many rows `table` has for the election, read as the owner (ballots have no grant). */
async function count(tx: Transaction, table: string, electionId: string, where = "true") {
  return asOwner(tx, async () => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}
           WHERE election_id = ${electionId} AND ${sql.raw(where)}`,
    );
    return rows[0]!.n;
  });
}

async function audits(tx: Transaction, entityId: string) {
  const { rows } = await tx.execute<{
    action: string;
    actor_type: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    redacted_at: string | null;
  }>(
    sql`SELECT action, actor_type, before, after, redacted_at FROM audit_entry
         WHERE entity_id = ${entityId} ORDER BY id`,
  );
  return rows;
}

/**
 * Moves the final result's date back: only election_guard sets it, so the test turns the guard
 * off as the owner for one statement (rolled back with the test).
 */
async function declaredAgo(tx: Transaction, electionId: string, interval: string) {
  await asOwner(tx, async () => {
    await tx.execute(sql`ALTER TABLE election DISABLE TRIGGER election_guard`);
    await tx.execute(
      sql`UPDATE election SET results_declared_at = now() - ${interval}::interval
           WHERE id = ${electionId}`,
    );
    await tx.execute(sql`ALTER TABLE election ENABLE TRIGGER election_guard`);
  });
}

interface Declared {
  electionId: string;
  positionId: string;
  /** The Chairperson's candidates: a is elected on paper, b and c are not. */
  candidates: [string, string, string];
  /** The Secretary's only candidate: elected unopposed (E3). */
  unopposed: string;
  members: string[];
}

/**
 * A Jerusalem HBC election, voted, tallied and declared: three candidates for Chairperson, one
 * for Secretary. Two members voted online (two ballots), one of them also on paper at a pilot,
 * and one was checked in. Paper elects a (5, 2, 1, one abstention, one spoilt); at a pilot the
 * online totals (0, 2, 0) are entered after the declaration, so they don't agree; at an official
 * election they are entered before the tally (1, 0, 1), and a wins with 6. With `tie`, a and b
 * tie for Chairperson: 5 each on paper (and 1 each online at an official election). With
 * `department`, it is KAYO's election instead: the nine members declared KAYO a day ago, and its
 * leader's signed list confirms them all (#171).
 */
async function declared(
  tx: Transaction,
  official = false,
  tie = false,
  checkInOnly = false,
  department = false,
): Promise<Declared> {
  const members: string[] = [];
  for (let i = 0; i < 9; i++) members.push(await aMember(tx, `Test Voter ${i}`));
  const roundId = official
    ? ok(await createRound(tx, OFFICER, { title: "January 2027 (test 121)" })).roundId
    : null;
  const { rows } = await tx.execute<{ id: string }>(
    department
      ? sql`SELECT id FROM department WHERE name = 'KAYO'`
      : sql`SELECT id FROM hbc WHERE name = 'Jerusalem'`,
  );
  const unitId = rows[0]!.id;
  if (department) {
    await asOwner(tx, async () => {
      for (const memberId of members) {
        await tx.execute(sql`
          INSERT INTO department_membership (member_id, department_id, state, valid_from)
          VALUES (${memberId}, ${unitId}, 'DECLARED', now() - interval '1 day')`);
      }
    });
  }
  const { electionId } = ok(
    await createElection(tx, OFFICER, {
      roundId,
      title: department ? "KAYO" : "Jerusalem HBC",
      scope: department
        ? { type: "DEPARTMENT", departmentId: unitId }
        : { type: "HBC", hbcId: unitId },
    }),
  );
  ok(
    await updateElection(tx, OFFICER, {
      electionId,
      version: 0,
      details: {
        votingOpensAt: new Date(Date.now() - 3_600_000),
        votingClosesAt: new Date(Date.now() + 3_600_000),
        ...(checkInOnly ? { onlineVoting: false } : {}),
      },
    }),
  );
  ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
  const positions = ok(await getElection(tx, OFFICER, electionId)).election.positions;
  const chair = positions.find((p) => p.title === "Chairperson")!;
  const secretary = positions.find((p) => p.title === "Secretary")!;
  const stand = async (positionId: string, memberId: string) => {
    const { candidateId } = ok(
      await nominate(tx, OFFICER, {
        positionId,
        memberId,
        source: "PRE",
        nominatedByMemberId: members[7]!,
        secondedByMemberId: members[8]!,
      }),
    );
    ok(await acceptCandidacy(tx, OFFICER, candidateId));
    return candidateId;
  };
  const candidates: [string, string, string] = [
    await stand(chair.id, members[0]!),
    await stand(chair.id, members[1]!),
    await stand(chair.id, members[2]!),
  ];
  const unopposed = await stand(secretary.id, members[3]!);
  if (department) {
    const listed = ok(await getElectionList(tx, OFFICER, electionId)).list.rows!.map(
      (r) => r.memberId,
    );
    ok(
      await recordListCheck(tx, OFFICER, {
        electionId,
        signerName: "Test Leader",
        signerRole: "DEPARTMENT_LEADER",
        signedOn: new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(
          new Date(),
        ),
        listCode: ok(await getElectionList(tx, OFFICER, electionId)).list.code!,
        belongMemberIds: members,
        listedMemberIds: listed,
        confirm: true,
      }),
    );
  }
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
  if (!checkInOnly) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const { fingerprint } = ok(
      await setPublicKey(tx, OFFICER, {
        electionId,
        version: await versionOf(tx, electionId),
        publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
      }),
    );
    ok(await confirmKeyFingerprint(tx, OFFICER, { electionId, fingerprint }));
  }
  ok(await advance(tx, electionId, "VOTING_OPEN"));
  for (const [i, memberId] of (checkInOnly ? [] : [members[4]!, members[5]!]).entries()) {
    await tx.execute(sql`
      INSERT INTO voter_participation (election_id, member_id, channel)
      VALUES (${electionId}, ${memberId}, 'ONLINE')`);
    await tx.execute(
      sql`SELECT public.cast_ballot(${electionId}::uuid, ${Buffer.from(`ballot ${i}`)})`,
    );
    await tx.execute(sql`
      INSERT INTO audit_entry (actor_type, action, entity_type, entity_id, after)
      VALUES ('PUBLIC', 'election.vote', 'election', ${electionId},
              ${JSON.stringify({ memberId, channel: "ONLINE" })}::jsonb)`);
  }
  ok(await checkIn(tx, OFFICER, { electionId, memberId: members[6]! }));
  if (!official) ok(await checkIn(tx, OFFICER, { electionId, memberId: members[4]! }));
  ok(await advance(tx, electionId, "VOTING_CLOSED"));

  const e = { electionId, positionId: chair.id };
  const [a, b, c] = candidates;
  const paper = {
    votes: { [a]: 5, [b]: tie ? 5 : 2, [c]: 1 },
    abstentions: 1,
    spoilt: 1,
  };
  // Entered wrong first, then re-entered: the re-entry's audit entry has the votes in `before`.
  const wrong = { ...paper, votes: { [a]: 4, [b]: 3, [c]: 1 } };
  ok(await enterPaperTally(tx, OFFICER, { ...e, totals: wrong }));
  ok(await enterPaperTally(tx, OFFICER, { ...e, totals: paper }));
  ok(await confirmPaperTally(tx, SECOND, { ...e, seen: paper }));
  const online = official
    ? { votes: { [a]: 1, [b]: tie ? 1 : 0, [c]: 1 }, abstentions: 0 }
    : { votes: { [a]: 0, [b]: 2, [c]: 0 }, abstentions: 0 };
  if (official && !checkInOnly) {
    ok(await enterOnlineTally(tx, OFFICER, { ...e, totals: online }));
    ok(await confirmOnlineTally(tx, SECOND, { ...e, seen: online }));
  }
  ok(await advance(tx, electionId, "TALLIED"));
  ok(await advance(tx, electionId, "RESULTS_DECLARED"));
  if (!official && !tie && !checkInOnly) {
    ok(await enterOnlineTally(tx, OFFICER, { ...e, totals: online }));
    ok(await confirmOnlineTally(tx, SECOND, { ...e, seen: online }));
  }
  return { electionId, positionId: chair.id, candidates, unopposed, members };
}

const NOTHING = { records: 0, nominations: 0, held: 0, awaitingRerun: 0, failed: 0 };

describe("a pilot's records after its paper result (D51, D52, D53)", () => {
  it("keeps everything for a week, removes who voted and the counts then, the nominations after two", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx);
      const { electionId } = e;
      const [a, b, c] = e.candidates;
      const turnout = { eligible: 9, votedOnline: 2, votedManual: 1, votedBoth: 1 };
      expect(ok(await getResults(tx, OFFICER, electionId)).turnout).toEqual(turnout);

      // Within the week, the 5-day complaint window among it, nothing goes, and the database
      // refuses an early removal whoever asks (EL011).
      await declaredAgo(tx, electionId, "6 days 23 hours");
      expect(await removeDueElectionRecords(tx)).toEqual(NOTHING);
      for (const fn of ["remove_election_records", "remove_election_nominations"]) {
        expect(
          await sqlState(tx, () =>
            tx.execute(sql`SELECT ${sql.raw(`public.${fn}`)}(${electionId}::uuid)`),
          ),
        ).toBe("EL011");
      }
      expect(await count(tx, "electorate_entry", electionId)).toBe(9);
      // The list check went in before nominations closed (D58, #139); a removal's entry names
      // the member, as the committee's record would.
      expect(await count(tx, "election_list_check", electionId)).toBe(1);
      await asOwner(tx, () =>
        tx.execute(sql`INSERT INTO audit_entry (actor_type, actor_id, action, entity_type, entity_id, after)
                       VALUES ('STAFF', 'test-committee', 'election.list_removal', 'election',
                               ${electionId}, ${JSON.stringify({ memberId: e.members[4] })}::jsonb)`),
      );

      // After a week: removed, once.
      await declaredAgo(tx, electionId, "7 days 1 minute");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, records: 1 });
      expect(await removeDueElectionRecords(tx)).toEqual(NOTHING);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.remove_election_records(${electionId}::uuid)`),
        ),
      ).toBe("EL011");

      // Who could vote and who voted (D51), with the member in their audit entries.
      expect(await count(tx, "electorate_entry", electionId)).toBe(0);
      expect(await count(tx, "voter_participation", electionId)).toBe(0);
      expect(await count(tx, "pilot_paper_checkin", electionId)).toBe(0);
      const entries = await audits(tx, electionId);
      const about = entries.filter((x) =>
        [
          "election.check_in",
          "election.pilot_paper_check_in",
          "election.vote",
          "election.list_removal",
        ].includes(x.action),
      );
      expect(about).toHaveLength(5);
      // Who signed the list check, and who it removed, go with the electorate (D62, #139).
      expect(await count(tx, "election_list_check", electionId)).toBe(0);
      expect(await count(tx, "election_list_removal", electionId)).toBe(0);
      for (const x of about) {
        expect(x.after).not.toHaveProperty("memberId");
        expect(x.redacted_at).not.toBeNull();
      }
      expect(JSON.stringify(entries)).not.toContain(e.members[4]!);

      // Every per-candidate count (D52): candidate lines and the whole online result at a
      // pilot, and the votes in the paper totals' entries. Abstentions and spoilt are kept (D72).
      expect(await count(tx, "paper_tally", electionId, "line = 'CANDIDATE'")).toBe(0);
      expect(await count(tx, "paper_tally", electionId, "line <> 'CANDIDATE'")).toBe(2);
      expect(await count(tx, "online_tally", electionId)).toBe(0);
      const paperEntries = entries.filter((x) => x.action === "election.enter_paper_tally");
      expect(paperEntries.map((x) => [x.before, x.after])).toEqual([
        [null, { positionId: e.positionId, abstentions: 1, spoilt: 1 }],
        [
          { positionId: e.positionId, abstentions: 1, spoilt: 1 },
          { positionId: e.positionId, abstentions: 1, spoilt: 1 },
        ],
      ]);
      // And the ballots (ADR 0004 §7).
      expect(await count(tx, "ballot", electionId)).toBe(0);
      expect(await count(tx, "ballot_cast", electionId)).toBe(0);

      // What is kept: the turnout, the totals, and that online and paper didn't agree.
      const { rows: kept } = await tx.execute(
        sql`SELECT position_id, paper_ballots, paper_abstentions, paper_spoilt, online_ballots,
                   online_abstentions, online_agrees
              FROM position_totals WHERE election_id = ${electionId}`,
      );
      expect(kept).toEqual([
        {
          position_id: e.positionId,
          paper_ballots: 10,
          paper_abstentions: 1,
          paper_spoilt: 1,
          online_ballots: 2,
          online_abstentions: 0,
          online_agrees: false,
        },
      ]);
      expect(entries.at(-1)).toMatchObject({
        action: "election.remove_records",
        actor_type: "SYSTEM",
        after: { positions: 1, electorate: 9, participation: 3, paperCheckIns: 1, ballots: 2 },
      });

      // The pages read what is kept: who was elected and the totals, no unsuccessful candidate.
      const results = ok(await getResults(tx, OFFICER, electionId));
      expect(results.turnout).toEqual(turnout);
      expect(results.removal).toMatchObject({
        recordsRemovedAt: expect.any(Date),
        nominationsRemovedAt: null,
        complaint: null,
        plan: { kind: "not_yet" },
      });
      const chair = results.results!.find((r) => r.title === "Chairperson")!;
      expect(chair).toMatchObject({
        outcome: { kind: "elected", elected: a },
        abstentions: 1,
        spoilt: 1,
        ballots: 10,
      });
      expect(chair.candidates).toEqual([
        { candidateId: a, name: "Test Voter 0", paper: null, online: null, total: null },
      ]);
      expect(results.results!.find((r) => r.title === "Secretary")!.outcome).toEqual({
        kind: "unopposed",
        elected: e.unopposed,
      });
      const day = ok(await getElectionDay(tx, OFFICER, electionId));
      expect(day.turnout).toEqual({
        eligible: 9,
        votedOnline: 2,
        checkedIn: 1,
        paperAfterOnline: 1,
      });
      const paper = ok(await getPaperTally(tx, OFFICER, electionId));
      expect(paper.positions).toEqual([
        expect.objectContaining({
          candidates: [{ candidateId: a, name: "Test Voter 0", votes: null }],
          ballots: 10,
          confirmed: true,
        }),
      ]);
      const online = ok(await getOnlineTally(tx, OFFICER, electionId));
      expect(online).toMatchObject({ ballots: null, editable: false, comparison: null });
      expect(online.keptComparison).toEqual([
        {
          positionId: e.positionId,
          title: "Chairperson",
          agree: false,
          ballots: { online: 2, paper: 10 },
          abstentions: { online: 0, paper: 1 },
          spoilt: 1,
        },
      ]);
      expect(ok(await getElection(tx, OFFICER, electionId)).election.electorate).toBeNull();

      // Nothing about the result can be entered or exported again.
      const again = { votes: { [a]: 0, [b]: 2, [c]: 0 }, abstentions: 0 };
      expect(await enterOnlineTally(tx, OFFICER, { ...e, totals: again })).toMatchObject({
        ok: false,
        reason: "wrong_status",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO online_tally (election_id, position_id, line, votes, entered_by_user_id)
            VALUES (${electionId}, ${e.positionId}, 'ABSTAIN', 0, 'test')`),
        ),
      ).toBe("EL001");
      expect(await exportBallots(tx, OFFICER, electionId)).toMatchObject({ ok: false });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT * FROM public.export_ballots(${electionId}::uuid, 'test')`),
        ),
      ).toBe("EL001");

      // Two weeks: the nominations and unsuccessful candidates go; who was elected stays.
      await declaredAgo(tx, electionId, "13 days 23 hours");
      expect(await removeDueElectionRecords(tx)).toEqual(NOTHING);
      await declaredAgo(tx, electionId, "14 days 1 minute");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, nominations: 1 });
      expect(await removeDueElectionRecords(tx)).toEqual(NOTHING);
      const { rows: left } = await tx.execute<{
        id: string;
        status: string;
        nominated_by_member_id: string | null;
        seconded_by_member_id: string | null;
      }>(
        sql`SELECT id, status, nominated_by_member_id, seconded_by_member_id FROM candidate
             WHERE election_id = ${electionId} ORDER BY id`,
      );
      expect(left).toEqual(
        [a, e.unopposed].sort().map((id) => ({
          id,
          status: "ELECTED",
          nominated_by_member_id: null,
          seconded_by_member_id: null,
        })),
      );
      for (const removed of [b, c]) {
        const trail = await audits(tx, removed);
        expect(trail.length).toBeGreaterThan(0);
        for (const x of trail) {
          expect(x).toMatchObject({ before: null, after: null });
          expect(x.redacted_at).not.toBeNull();
        }
      }
      const nomination = (await audits(tx, a)).find((x) => x.action === "candidate.nominate")!;
      expect(nomination.after).toMatchObject({ memberId: e.members[0], positionId: e.positionId });
      expect(nomination.after).not.toHaveProperty("nominatedByMemberId");
      expect(nomination.after).not.toHaveProperty("secondedByMemberId");
      expect((await audits(tx, electionId)).at(-1)).toMatchObject({
        action: "election.remove_nominations",
        actor_type: "SYSTEM",
        after: { removed: 2, kept: 2 },
      });
      const final = ok(await getResults(tx, SUPER, electionId));
      expect(final.removal!.plan).toEqual({ kind: "done" });
      expect(final.results!.find((r) => r.title === "Chairperson")!.outcome).toEqual({
        kind: "elected",
        elected: a,
      });
      expect(ok(await getResults(tx, SUPER, electionId)).turnout).toEqual(turnout);
    });
  });
});

describe("an official election's records (D51, D52, D72)", () => {
  it("keeps the online and paper totals, and the abstention lines, and removes the rest", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx, true);
      const [a] = e.candidates;
      await declaredAgo(tx, e.electionId, "8 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, records: 1 });
      expect(await count(tx, "online_tally", e.electionId, "line = 'CANDIDATE'")).toBe(0);
      expect(await count(tx, "online_tally", e.electionId, "line = 'ABSTAIN'")).toBe(1);
      const { rows } = await tx.execute(
        sql`SELECT online_ballots, online_abstentions, online_agrees FROM position_totals
             WHERE election_id = ${e.electionId}`,
      );
      expect(rows).toEqual([{ online_ballots: 2, online_abstentions: 0, online_agrees: null }]);
      const chair = ok(await getResults(tx, OFFICER, e.electionId)).results!.find(
        (r) => r.title === "Chairperson",
      )!;
      // Paper and online together: 10 + 2 ballots, 1 + 0 abstentions.
      expect(chair).toMatchObject({
        outcome: { kind: "elected", elected: a },
        ballots: 12,
        abstentions: 1,
        spoilt: 1,
      });
      // A missed run catches up: the two-week removal follows in the same night.
      await declaredAgo(tx, e.electionId, "20 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, nominations: 1 });
    });
  });

  it("unlinks a department roster from who signed it, keeping the confirmations (D51, D62, #171)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx, true, false, false, true);
      const linked = async () => {
        const { rows } = await tx.execute<{ state: string; linked: boolean }>(
          sql`SELECT state, confirmed_in_election_id IS NOT NULL AS linked
                FROM department_membership
               WHERE member_id = ANY(${`{${e.members.join(",")}}`}::uuid[])`,
        );
        return rows;
      };
      expect(await linked()).toEqual(e.members.map(() => ({ state: "CONFIRMED", linked: true })));
      await declaredAgo(tx, e.electionId, "8 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, records: 1 });
      expect(await linked()).toEqual(e.members.map(() => ({ state: "CONFIRMED", linked: false })));
      expect(await count(tx, "election_list_check", e.electionId)).toBe(0);
      const removal = (await audits(tx, e.electionId)).find(
        (a) => a.action === "election.remove_records",
      );
      expect(removal!.after).toMatchObject({ rosterConfirmations: 9, listRemovals: 0 });
      // Who signed goes with the electorate: as what and when, too (D62); the counts stay.
      const check = (await audits(tx, e.electionId)).find(
        (a) => a.action === "election.record_list_check",
      );
      expect(check!.after).toEqual({ removed: 0, confirmed: 9 });
      expect(check!.redacted_at).not.toBeNull();
    });
  });

  it("removes a check-in-only election's records: paper alone, no ballots (D37)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx, true, false, true);
      const [a] = e.candidates;
      await declaredAgo(tx, e.electionId, "8 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, records: 1 });
      expect(await count(tx, "electorate_entry", e.electionId)).toBe(0);
      expect(await count(tx, "voter_participation", e.electionId)).toBe(0);
      expect(await count(tx, "paper_tally", e.electionId, "line = 'CANDIDATE'")).toBe(0);
      const { rows } = await tx.execute(
        sql`SELECT paper_ballots, online_ballots, online_agrees FROM position_totals
             WHERE election_id = ${e.electionId}`,
      );
      expect(rows).toEqual([{ paper_ballots: 10, online_ballots: null, online_agrees: null }]);
      const chair = ok(await getResults(tx, OFFICER, e.electionId)).results!.find(
        (r) => r.title === "Chairperson",
      )!;
      expect(chair).toMatchObject({ outcome: { kind: "elected", elected: a }, ballots: 10 });
      const checkIn = (await audits(tx, e.electionId)).find(
        (x) => x.action === "election.check_in",
      )!;
      expect(checkIn.after).not.toHaveProperty("memberId");
    });
  });

  it("counts a removal the database refuses as failed, with its SQLSTATE, and goes on", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const broken = await declared(tx, true);
      const fine = await declared(tx, true);
      // Without its turnout, the database won't remove an election's records (D53).
      await asOwner(tx, () =>
        tx.execute(sql`DELETE FROM election_turnout WHERE election_id = ${broken.electionId}`),
      );
      await declaredAgo(tx, broken.electionId, "20 days");
      await declaredAgo(tx, fine.electionId, "8 days");
      expect(await removeDueElectionRecords(tx)).toEqual({
        ...NOTHING,
        records: 1,
        failed: 1,
        firstFailure: "EL011",
      });
      // The failed one's records are all still there, and its nominations weren't tried.
      expect(await count(tx, "electorate_entry", broken.electionId)).toBe(9);
      expect(await count(tx, "electorate_entry", fine.electionId)).toBe(0);
    });
  });

  it("does both in order when a whole fortnight went by", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx, true);
      await declaredAgo(tx, e.electionId, "15 days");
      expect(await removeDueElectionRecords(tx)).toEqual({
        ...NOTHING,
        records: 1,
        nominations: 1,
      });
    });
  });
});

describe("a tie (D51, #228)", () => {
  it("removes a tied pilot on time, keeping the tied candidates so it still reads as a tie", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx, false, true);
      const [a, b, c] = e.candidates;
      await declaredAgo(tx, e.electionId, "8 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, records: 1 });
      expect(await count(tx, "electorate_entry", e.electionId)).toBe(0);
      const chair = () =>
        getResults(tx, OFFICER, e.electionId).then((r) =>
          ok(r).results!.find((p) => p.title === "Chairperson")!,
        );
      const tied = { kind: "tied", tied: expect.arrayContaining([a, b]) };
      expect(await chair()).toMatchObject({ outcome: tied, ballots: 13 });
      expect((await chair()).candidates.map((x) => x.candidateId).sort()).toEqual([a, b].sort());
      // The online totals were never entered: the comparison is kept as not compared.
      expect(ok(await getOnlineTally(tx, OFFICER, e.electionId)).keptComparison).toMatchObject([
        { agree: null },
      ]);

      await declaredAgo(tx, e.electionId, "15 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, nominations: 1 });
      expect((await chair()).outcome).toEqual(tied);
      expect(await count(tx, "candidate", e.electionId, "nominated_by_member_id IS NOT NULL")).toBe(
        0,
      );
      expect(await count(tx, "candidate", e.electionId, `id = '${c}'`)).toBe(0);
      expect((await audits(tx, e.electionId)).at(-1)).toMatchObject({
        action: "election.remove_nominations",
        after: { removed: 1, kept: 3 },
      });
    });
  });

  it("removes nothing of an official election's tie: the re-run's result is the final one", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx, true, true);
      await declaredAgo(tx, e.electionId, "30 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, awaitingRerun: 1 });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.remove_election_records(${e.electionId}::uuid)`),
        ),
      ).toBe("EL011");
      expect(await count(tx, "electorate_entry", e.electionId)).toBe(9);
      expect(ok(await getResults(tx, OFFICER, e.electionId)).removal!.plan).toEqual({
        kind: "awaiting_rerun",
      });
    });
  });
});

describe("a complaint holds the removal (D53, D74)", () => {
  it("holds both removals while open, audits the hold and its release, then lets them run", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx);
      const { electionId } = e;

      const { complaintId } = ok(await openComplaint(tx, SUPER, { electionId }));
      expect(await openComplaint(tx, OFFICER, { electionId })).toEqual({
        ok: false,
        reason: "already_recorded",
      });
      const opened = (await audits(tx, electionId)).at(-1)!;
      expect(opened).toMatchObject({
        action: "election.open_complaint",
        actor_type: "STAFF",
        after: { complaintId },
      });
      const shown = ok(await getResults(tx, OFFICER, electionId)).removal!;
      expect(shown.complaint).toEqual({ id: complaintId, openedAt: expect.any(Date) });

      // Due, but held: the job skips it and the database refuses it.
      await declaredAgo(tx, electionId, "8 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, held: 1 });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.remove_election_records(${electionId}::uuid)`),
        ),
      ).toBe("EL011");
      expect(await count(tx, "electorate_entry", electionId)).toBe(9);
      expect(await count(tx, "ballot", electionId)).toBe(2);
      expect(ok(await getResults(tx, OFFICER, electionId)).removal!.plan).toEqual({
        kind: "held",
        steps: ["records"],
      });

      // Settled, by another committee member: the next run removes what is due.
      expect(
        await settleComplaint(tx, OFFICER, {
          electionId,
          complaintId: "00000000-0000-4000-8000-000000000121",
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      ok(await settleComplaint(tx, OFFICER, { electionId, complaintId }));
      expect(await settleComplaint(tx, OFFICER, { electionId, complaintId })).toEqual({
        ok: false,
        reason: "not_found",
      });
      expect((await audits(tx, electionId)).at(-1)).toMatchObject({
        action: "election.settle_complaint",
        after: { complaintId },
      });
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, records: 1 });

      // A complaint recorded after the first removal holds the nominations.
      const second = ok(await openComplaint(tx, OFFICER, { electionId }));
      await declaredAgo(tx, electionId, "15 days");
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, held: 1 });
      expect(await count(tx, "candidate", electionId)).toBe(4);
      ok(await settleComplaint(tx, SUPER, { electionId, complaintId: second.complaintId }));
      expect(await removeDueElectionRecords(tx)).toEqual({ ...NOTHING, nominations: 1 });

      // Once everything is removed, there is nothing left to hold.
      expect(await openComplaint(tx, OFFICER, { electionId })).toEqual({
        ok: false,
        reason: "wrong_status",
      });
    });
  });

  it("is recorded only after the declaration; its times are the database's; settled once", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const members = [await aMember(tx, "Test Voter x")];
      expect(members).toHaveLength(1);
      const { rows: hbc } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM hbc WHERE name = 'Jerusalem'`,
      );
      const { electionId } = ok(
        await createElection(tx, OFFICER, {
          roundId: null,
          title: "Jerusalem HBC (draft)",
          scope: { type: "HBC", hbcId: hbc[0]!.id },
        }),
      );
      expect(await openComplaint(tx, OFFICER, { electionId })).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`INSERT INTO election_complaint (election_id, opened_by_user_id)
                         VALUES (${electionId}, 'test')`),
        ),
      ).toBe("EL001");

      const e = await declared(tx);
      const { rows } = await tx.execute<{ id: string; opened_at: Date }>(
        sql`INSERT INTO election_complaint (election_id, opened_by_user_id, opened_at)
            VALUES (${e.electionId}, 'test', now() - interval '30 days')
            RETURNING id, opened_at`,
      );
      const { rows: clock } = await tx.execute<{ now: Date }>(sql`SELECT now() AS now`);
      expect(rows[0]!.opened_at).toEqual(clock[0]!.now);
      const id = rows[0]!.id;
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election_complaint SET opened_by_user_id = 'x' WHERE id = ${id}`),
        ),
      ).toBe("42501");
      await tx.execute(
        sql`UPDATE election_complaint SET settled_by_user_id = 'test', settled_at = now() - interval '9 days'
             WHERE id = ${id}`,
      );
      const { rows: settled } = await tx.execute<{ settled_at: Date }>(
        sql`SELECT settled_at FROM election_complaint WHERE id = ${id}`,
      );
      expect(settled[0]!.settled_at).toEqual(clock[0]!.now);
      expect(
        await sqlState(tx, () =>
          tx.execute(
            sql`UPDATE election_complaint SET settled_by_user_id = 'again' WHERE id = ${id}`,
          ),
        ),
      ).toBe("EL001");
      expect(
        await sqlState(tx, () => tx.execute(sql`DELETE FROM election_complaint WHERE id = ${id}`)),
      ).toBe("42501");
    });
  });
});

describe("the application can't remove early, or undo a removal (§7.10)", () => {
  it("has no privilege to set the removal times, delete records or write the kept totals", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await declared(tx);
      const refused = async (statement: ReturnType<typeof sql>) =>
        sqlState(tx, () => tx.execute(statement));
      expect(
        await refused(
          sql`UPDATE election SET records_removed_at = now() WHERE id = ${e.electionId}`,
        ),
      ).toBe("42501");
      expect(
        await refused(
          sql`UPDATE election SET nominations_removed_at = now() WHERE id = ${e.electionId}`,
        ),
      ).toBe("42501");
      for (const table of [
        "electorate_entry",
        "voter_participation",
        "pilot_paper_checkin",
        "paper_tally",
        "online_tally",
        "candidate",
        "position_totals",
      ]) {
        expect(
          await refused(
            sql`DELETE FROM ${sql.identifier(table)} WHERE election_id = ${e.electionId}`,
          ),
          table,
        ).toBe("42501");
      }
      expect(
        await refused(sql`INSERT INTO position_totals (position_id, election_id, paper_ballots,
                                                       paper_abstentions, paper_spoilt)
                          VALUES (${e.positionId}, ${e.electionId}, 0, 0, 0)`),
      ).toBe("42501");
      expect(
        await refused(
          sql`UPDATE candidate SET nominated_by_member_id = NULL WHERE election_id = ${e.electionId}`,
        ),
      ).toBe("42501");
      // Not even the owner clears a nominator before the nominations are removed.
      expect(
        await asOwner(tx, () =>
          refused(sql`UPDATE candidate SET nominated_by_member_id = NULL,
                                           seconded_by_member_id = NULL
                       WHERE id = ${e.candidates[0]}`),
        ),
      ).toBe("EL001");
    });
  });

  it("runs from the daily cron as elections.remove_records", () => {
    expect(DAILY_JOBS.map((j) => j.name)).toContain("elections.remove_records");
  });
});

describe("authorisation for every role/action pair (rule 1, §7.4, D74)", () => {
  const ROLES: (StaffRole | "none")[] = [
    "ELECTION_COMMITTEE_MEMBER",
    "SUPER_ADMIN",
    "MEMBERSHIP_ADMIN",
    "REGISTRATION_OFFICER",
    "none",
  ];
  const unknown = "00000000-0000-4000-8000-000000000121";
  const allowed: StaffRole[] = ["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"];
  for (const role of ROLES) {
    it(`${role}`, async () => {
      await rolledBack(db, async (tx) => {
        await asApp(tx);
        const actor = actorWith(role === "none" ? [] : [role], "test-roles-121");
        const results = [
          await openComplaint(tx, actor, { electionId: unknown }),
          await settleComplaint(tx, actor, { electionId: unknown, complaintId: unknown }),
        ];
        for (const result of results) {
          const forbidden = !result.ok && result.reason === "forbidden";
          expect(forbidden).toBe(role === "none" || !allowed.includes(role));
        }
      });
    });
  }
});
