import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../../src/db";
import { GLOBAL, type StaffRole } from "../../src/modules/access";
import {
  acceptCandidacy,
  advanceElection,
  confirmPaperTally,
  createElection,
  createRerun,
  createRound,
  enterPaperTally,
  getElection,
  getIntegrityReport,
  getResults,
  nominate,
  openComplaint,
  removeDueElectionRecords,
  updateElection,
  withdrawCandidacy,
  type ElectionActor,
} from "../../src/modules/elections";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asOwner } from "./staff";

// Re-runs for an official election's tie, and office holders (#228, E3, D52, D56, D77,
// database-design.md §7.13), against real Postgres, as app_runtime. Every person is synthetic.
// FWO numbers start 228 and phones +25470228, so they can't meet another test file's.

const db = connectTestDrizzle();

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const OFFICER = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-officer-228");
const SECOND = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-second-228");
const SUPER = actorWith(["SUPER_ADMIN"], "test-super-228");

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
        VALUES (${`228${n}`}, ${name}, ${`+25470228${n}`}, 'en', now() - interval '1 day')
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
  // D58: a regular HBC election closes nominations only after its list check; a re-run has none.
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

/** The election's candidates, in the order their members were made (A, B, C, D). */
async function statuses(tx: Transaction, electionId: string) {
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ id: string; member_id: string; status: string }>(
      sql`SELECT c.id, c.member_id, c.status FROM candidate c JOIN member m ON m.id = c.member_id
           WHERE c.election_id = ${electionId} ORDER BY m.fwo_number`,
    ),
  );
  return rows;
}

async function officeHolders(tx: Transaction, electionId: string) {
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ position_id: string; member_id: string; member_name: string }>(
      sql`SELECT position_id, member_id, member_name FROM office_holder
           WHERE election_id = ${electionId} ORDER BY member_name`,
    ),
  );
  return rows;
}

async function audits(tx: Transaction, entityId: string) {
  const { rows } = await tx.execute<{
    action: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }>(sql`SELECT action, before, after FROM audit_entry WHERE entity_id = ${entityId} ORDER BY id`);
  return rows;
}

/**
 * Moves a re-run's creation, or an election's final result, back: election_guard sets both and
 * refuses a change, so the test turns it off as the owner for one statement (rolled back with
 * the test).
 */
async function backdate(
  tx: Transaction,
  electionId: string,
  column: "created_at" | "results_declared_at",
  interval: string,
) {
  await asOwner(tx, async () => {
    await tx.execute(sql`ALTER TABLE election DISABLE TRIGGER election_guard`);
    await tx.execute(
      sql`UPDATE election SET ${sql.identifier(column)} = now() - ${interval}::interval
           WHERE id = ${electionId}`,
    );
    await tx.execute(sql`ALTER TABLE election ENABLE TRIGGER election_guard`);
  });
}

const ANHOUR = 3_600_000;

/** Paper votes for one position: confirmed by a second committee member (D72). */
async function paper(
  tx: Transaction,
  electionId: string,
  positionId: string,
  votes: Record<string, number>,
) {
  const totals = { votes, abstentions: 0, spoilt: 0 };
  ok(await enterPaperTally(tx, OFFICER, { electionId, positionId, totals }));
  ok(await confirmPaperTally(tx, SECOND, { electionId, positionId, seen: totals }));
}

interface Tied {
  roundId: string | null;
  electionId: string;
  /** Chairperson: a and b tie on 4, c has 1. */
  positionId: string;
  candidates: { a: string; b: string; c: string };
  memberIds: { a: string; b: string; c: string };
  /** Secretary: elected unopposed (E3). */
  secretary: { positionId: string; memberId: string };
  members: string[];
}

/**
 * A Jerusalem HBC election, check-in only, voted on paper and declared, in which Test Candidate
 * A and Test Candidate B tie for Chairperson. Test Candidate D is elected Secretary unopposed.
 * With `pilot`, it is a pilot, whose ties are settled on paper (D51).
 */
async function tiedElection(tx: Transaction, pilot = false): Promise<Tied> {
  const members: string[] = [];
  for (const name of ["A", "B", "C", "D", "E", "F", "G", "H"]) {
    members.push(await aMember(tx, `Test Candidate ${name}`));
  }
  const roundId = pilot
    ? null
    : ok(await createRound(tx, OFFICER, { title: "January 2027 (test 228)" })).roundId;
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id FROM hbc WHERE name = 'Jerusalem'`,
  );
  const { electionId } = ok(
    await createElection(tx, OFFICER, {
      roundId,
      title: "Jerusalem HBC",
      scope: { type: "HBC", hbcId: rows[0]!.id },
    }),
  );
  ok(
    await updateElection(tx, OFFICER, {
      electionId,
      version: 0,
      details: {
        onlineVoting: false,
        votingOpensAt: new Date(Date.now() - ANHOUR),
        votingClosesAt: new Date(Date.now() + ANHOUR),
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
        nominatedByMemberId: members[6]!,
        secondedByMemberId: members[7]!,
      }),
    );
    ok(await acceptCandidacy(tx, OFFICER, candidateId));
    return candidateId;
  };
  const a = await stand(chair.id, members[0]!);
  const b = await stand(chair.id, members[1]!);
  const c = await stand(chair.id, members[2]!);
  await stand(secretary.id, members[3]!);
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
  ok(await advance(tx, electionId, "VOTING_OPEN"));
  ok(await advance(tx, electionId, "VOTING_CLOSED"));
  await paper(tx, electionId, chair.id, { [a]: 4, [b]: 4, [c]: 1 });
  ok(await advance(tx, electionId, "TALLIED"));
  ok(await advance(tx, electionId, "RESULTS_DECLARED"));
  return {
    roundId,
    electionId,
    positionId: chair.id,
    candidates: { a, b, c },
    memberIds: { a: members[0]!, b: members[1]!, c: members[2]! },
    secretary: { positionId: secretary.id, memberId: members[3]! },
    members,
  };
}

/** The re-run's one position, and its candidates by member. */
async function rerunOf(tx: Transaction, rerunId: string) {
  const e = ok(await getElection(tx, OFFICER, rerunId)).election;
  const position = e.positions[0]!;
  const byMember = (memberId: string) => position.candidates.find((c) => c.memberId === memberId)!;
  return { election: e, position, byMember };
}

/** Takes a re-run, created yesterday, through voting on paper to its declared result. */
async function voteRerun(tx: Transaction, rerunId: string, votes: Record<string, number> | null) {
  await backdate(tx, rerunId, "created_at", "1 day");
  ok(
    await updateElection(tx, OFFICER, {
      electionId: rerunId,
      version: await versionOf(tx, rerunId),
      details: {
        votingOpensAt: new Date(Date.now() - ANHOUR),
        votingClosesAt: new Date(Date.now() + ANHOUR),
      },
    }),
  );
  ok(await advance(tx, rerunId, "NOMINATIONS_CLOSED"));
  ok(await advance(tx, rerunId, "VOTING_OPEN"));
  ok(await advance(tx, rerunId, "VOTING_CLOSED"));
  const { position } = await rerunOf(tx, rerunId);
  if (votes) await paper(tx, rerunId, position.id, votes);
  ok(await advance(tx, rerunId, "TALLIED"));
  ok(await advance(tx, rerunId, "RESULTS_DECLARED"));
}

describe("creating a re-run (E3, D77)", () => {
  it("opens one for the tie, between only the tied candidates, with the original's voters", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );

      const { election: rerun, position } = await rerunOf(tx, rerunId);
      expect(rerun).toMatchObject({
        kind: "RERUN",
        status: "NOMINATIONS_OPEN",
        roundId: t.roundId,
        scopeType: "HBC",
        isPilot: false,
        onlineVoting: false,
        title: "Jerusalem HBC: Chairperson re-run",
        rerunOf: { electionId: t.electionId, title: "Jerusalem HBC", position: "Chairperson" },
        // The original's frozen list, member for member (D51): all eight, none new.
        electorate: { frozen: false, eligible: 8 },
        listCheckRecorded: null,
      });
      expect(rerun.positions).toHaveLength(1);
      expect(position.title).toBe("Chairperson");
      // Entered together, so listed by name, the same on every read (#260).
      expect(position.candidates.map((c) => [c.memberId, c.status])).toEqual([
        [t.memberIds.a, "ACCEPTED"],
        [t.memberIds.b, "ACCEPTED"],
      ]);
      // The original's position links to it.
      const original = ok(await getElection(tx, OFFICER, t.electionId)).election;
      expect(original.positions.find((p) => p.id === t.positionId)!.rerun).toEqual({
        electionId: rerunId,
        title: "Jerusalem HBC: Chairperson re-run",
        status: "NOMINATIONS_OPEN",
      });

      // Audited in the same transaction: the creation, nominations opening, each candidate.
      expect((await audits(tx, rerunId)).map((x) => x.action)).toEqual([
        "election.create",
        "election.open_nominations",
      ]);
      expect((await audits(tx, rerunId))[0]!.after).toMatchObject({
        kind: "RERUN",
        parentElectionId: t.electionId,
        rerunPositionId: t.positionId,
      });
      expect((await audits(tx, position.candidates[0]!.id))[0]).toMatchObject({
        action: "candidate.nominate",
        after: { rerunOfCandidateId: t.candidates.a, status: "ACCEPTED" },
      });

      // One re-run per tie.
      expect(
        await createRerun(tx, SUPER, { electionId: t.electionId, positionId: t.positionId }),
      ).toEqual({ ok: false, reason: "rerun_exists" });
    });
  });

  it("refuses a position that isn't tied, a pilot, and an election not yet declared", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      expect(
        await createRerun(tx, OFFICER, {
          electionId: t.electionId,
          positionId: t.secretary.positionId,
        }),
      ).toEqual({ ok: false, reason: "wrong_status" });
      expect(
        await createRerun(tx, OFFICER, {
          electionId: t.electionId,
          positionId: "00000000-0000-4000-8000-000000000228",
        }),
      ).toEqual({ ok: false, reason: "not_found" });

      const pilot = await tiedElection(tx, true);
      expect(
        await createRerun(tx, OFFICER, {
          electionId: pilot.electionId,
          positionId: pilot.positionId,
        }),
      ).toEqual({ ok: false, reason: "wrong_status" });

      // The database refuses one inserted directly, whoever writes it: for a pilot, or for an
      // official election's untied position (EL001).
      const insert = (parent: string, positionId: string, roundId: string | null) =>
        tx.execute(sql`
          INSERT INTO election (round_id, is_pilot, title, scope_type, hbc_id, kind,
                                parent_election_id, rerun_position_id, created_by_user_id)
          SELECT ${roundId}::uuid, ${roundId === null}, 'Test re-run', e.scope_type, e.hbc_id,
                 'RERUN', e.id, ${positionId}::uuid, 'test-officer-228'
            FROM election e WHERE e.id = ${parent}::uuid`);
      expect(await sqlState(tx, () => insert(pilot.electionId, pilot.positionId, null))).toBe(
        "EL001",
      );
      expect(
        await sqlState(tx, () => insert(t.electionId, t.secretary.positionId, t.roundId)),
      ).toBe("EL001");
    });
  });

  it("nominates no one else, and lets the re-run close nominations without a list check", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const { position } = await rerunOf(tx, rerunId);
      // Not even the third candidate of the original.
      const third = await nominate(tx, OFFICER, {
        positionId: position.id,
        memberId: t.memberIds.c,
        source: "PRE",
        nominatedByMemberId: t.members[6]!,
        secondedByMemberId: t.members[7]!,
      });
      expect(third.ok).toBe(false);
      // D56's one-candidacy-per-round index leaves the re-run's candidates out: they still stand
      // for their tied position in the original.
      expect(await statuses(tx, rerunId)).toHaveLength(2);

      // No list check of its own: the original's applies (D58, D77). Its integrity report runs
      // from the original's freeze, where the original's report ends, to its own.
      const { rows: closed } = await tx.execute<{ at: Date }>(
        sql`SELECT nominations_closed_at AS at FROM election WHERE id = ${t.electionId}`,
      );
      const { report } = ok(await getIntegrityReport(tx, OFFICER, rerunId));
      expect(report.from).toEqual(new Date(closed[0]!.at));
      expect(report.frozen).toBe(false);
      expect(
        await advanceElection(tx, OFFICER, {
          electionId: rerunId,
          version: await versionOf(tx, rerunId),
          to: "NOMINATIONS_CLOSED",
        }),
      ).toMatchObject({ ok: true });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO election_list_check (election_id, signer_name, signer_role, signed_on, recorded_by_user_id)
            VALUES (${rerunId}, 'Test Signer', 'HBC_CHAIR', current_date, 'test-officer-228')`),
        ),
      ).not.toBeNull();
    });
  });

  it("votes on the original's frozen list, not on who would count now (D51, D77)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      // After the original's freeze: one member joins Jerusalem (approved before the re-run
      // opens, so a fresh count would take them), and one of its voters transfers out (so a
      // fresh count would drop them).
      const late = await aMember(tx, "Test Late Joiner");
      await asOwner(tx, () =>
        tx.execute(sql`UPDATE member_hbc_assignment SET valid_to = now()
                        WHERE member_id = ${t.members[5]!} AND valid_to IS NULL`),
      );
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      expect((await rerunOf(tx, rerunId)).election.electorate).toMatchObject({ eligible: 8 });
      ok(await advance(tx, rerunId, "NOMINATIONS_CLOSED"));
      const entries = async (electionId: string) =>
        (
          await asOwner(tx, () =>
            tx.execute<{ member_id: string; remote_allowed: boolean }>(
              sql`SELECT member_id, remote_allowed FROM electorate_entry
                   WHERE election_id = ${electionId} ORDER BY member_id`,
            ),
          )
        ).rows;
      const frozen = await entries(rerunId);
      expect(frozen).toEqual(await entries(t.electionId));
      expect(frozen.map((e) => e.member_id)).toContain(t.members[5]);
      expect(frozen.map((e) => e.member_id)).not.toContain(late);
    });
  });

  it("refuses a voting window that opens on the day the re-run was created (EL016)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const window = (opens: Date) =>
        updateElection(tx, OFFICER, {
          electionId: rerunId,
          version: 1,
          details: { votingOpensAt: opens, votingClosesAt: new Date(opens.getTime() + ANHOUR) },
        });
      expect(await window(new Date(Date.now() + 60_000))).toEqual({
        ok: false,
        reason: "rerun_same_day",
      });
      ok(await window(new Date(Date.now() + 2 * 24 * ANHOUR)));
    });
  });
});

describe("a re-run's creation time (EL016)", () => {
  it("is the database's, whatever the writer sends", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      // Inserted directly, claiming to be two days old, with voting in five minutes.
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO election (round_id, title, scope_type, hbc_id, online_voting, kind,
                                  parent_election_id, rerun_position_id, created_by_user_id,
                                  created_at, voting_opens_at, voting_closes_at)
            SELECT e.round_id, 'Test re-run', e.scope_type, e.hbc_id, false, 'RERUN', e.id,
                   ${t.positionId}::uuid, 'test-officer-228', now() - interval '2 days',
                   now() + interval '5 minutes', now() + interval '1 hour'
              FROM election e WHERE e.id = ${t.electionId}`),
        ),
      ).toBe("EL016");
    });
  });
});

describe("a re-run decides the original's tie (D77)", () => {
  it("elects the re-run's winner in the original, audited, and records the office holder", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      // Declared: the unopposed Secretary is an office holder, the tie isn't yet (D52).
      expect(await officeHolders(tx, t.electionId)).toEqual([
        {
          position_id: t.secretary.positionId,
          member_id: t.secretary.memberId,
          member_name: "Test Candidate D",
        },
      ]);
      expect(ok(await getResults(tx, OFFICER, t.electionId)).removal!.finalResultAt).toBeNull();

      const { electionId: rerunId } = ok(
        await createRerun(tx, SUPER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const { byMember } = await rerunOf(tx, rerunId);
      await voteRerun(tx, rerunId, {
        [byMember(t.memberIds.a).id]: 3,
        [byMember(t.memberIds.b).id]: 5,
      });

      expect((await statuses(tx, t.electionId)).slice(0, 3).map((c) => c.status)).toEqual([
        "NOT_ELECTED",
        "ELECTED",
        "NOT_ELECTED",
      ]);
      // In the re-run, its own outcome; no office holder for it: the original's position is filled.
      expect((await statuses(tx, rerunId)).map((c) => c.status)).toEqual([
        "NOT_ELECTED",
        "ELECTED",
      ]);
      expect(await officeHolders(tx, t.electionId)).toEqual([
        { position_id: t.positionId, member_id: t.memberIds.b, member_name: "Test Candidate B" },
        {
          position_id: t.secretary.positionId,
          member_id: t.secretary.memberId,
          member_name: "Test Candidate D",
        },
      ]);
      expect(await officeHolders(tx, rerunId)).toEqual([]);
      expect(await audits(tx, t.candidates.b)).toContainEqual({
        action: "candidate.settle_by_rerun",
        before: { status: "TIED" },
        after: { status: "ELECTED", rerunElectionId: rerunId },
      });
      expect(await audits(tx, t.candidates.a)).toContainEqual({
        action: "candidate.settle_by_rerun",
        before: { status: "TIED" },
        after: { status: "NOT_ELECTED", rerunElectionId: rerunId },
      });

      // The final result is the re-run's: the original's removal counts from it.
      const removal = ok(await getResults(tx, OFFICER, t.electionId)).removal!;
      const rerunDeclared = ok(await getResults(tx, OFFICER, rerunId)).resultsDeclaredAt;
      expect(removal.finalResultAt).toEqual(rerunDeclared);
    });
  });

  it("counts a withdrawal as not elected, and elects the one left unopposed", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const { byMember } = await rerunOf(tx, rerunId);
      ok(await withdrawCandidacy(tx, OFFICER, byMember(t.memberIds.a).id));
      // At once in the original, with its own audit entry.
      expect((await statuses(tx, t.electionId))[0]!.status).toBe("NOT_ELECTED");
      expect(await audits(tx, t.candidates.a)).toContainEqual({
        action: "candidate.settle_by_rerun",
        before: { status: "TIED" },
        after: { status: "NOT_ELECTED", rerunElectionId: rerunId },
      });
      expect((await statuses(tx, t.electionId))[1]!.status).toBe("TIED");

      await voteRerun(tx, rerunId, null);
      expect((await statuses(tx, t.electionId))[1]!.status).toBe("ELECTED");
      expect((await officeHolders(tx, t.electionId)).map((h) => h.member_name)).toEqual([
        "Test Candidate B",
        "Test Candidate D",
      ]);
    });
  });

  it("refuses to settle a tie without the re-run's result, whoever writes it", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE candidate SET status = 'ELECTED' WHERE id = ${t.candidates.a}`),
        ),
      ).toBe("EL001");
      // Nor may the app write an office holder itself (D52): only the database's trigger does.
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO office_holder (election_id, position_id, round_id, member_id, member_name)
            VALUES (${t.electionId}, ${t.positionId}, ${t.roundId}, ${t.memberIds.a}, 'Test')`),
        ),
      ).toBe("42501");
    });
  });

  it("ties again: a re-run of the re-run decides, and carries back to the original", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      const { electionId: first } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const one = await rerunOf(tx, first);
      await voteRerun(tx, first, {
        [one.byMember(t.memberIds.a).id]: 4,
        [one.byMember(t.memberIds.b).id]: 4,
      });
      expect((await statuses(tx, t.electionId))[0]!.status).toBe("TIED");
      expect(ok(await getResults(tx, OFFICER, t.electionId)).removal!.finalResultAt).toBeNull();

      const { electionId: second } = ok(
        await createRerun(tx, OFFICER, { electionId: first, positionId: one.position.id }),
      );
      const two = await rerunOf(tx, second);
      await voteRerun(tx, second, {
        [two.byMember(t.memberIds.a).id]: 6,
        [two.byMember(t.memberIds.b).id]: 2,
      });
      expect((await statuses(tx, first)).map((c) => c.status)).toEqual(["ELECTED", "NOT_ELECTED"]);
      expect((await statuses(tx, t.electionId)).slice(0, 2).map((c) => c.status)).toEqual([
        "ELECTED",
        "NOT_ELECTED",
      ]);
      expect((await officeHolders(tx, t.electionId)).map((h) => h.member_id)).toContain(
        t.memberIds.a,
      );
    });
  });
});

describe("removal after a re-run's result (D51–D53, D77)", () => {
  it("waits for the re-run, then counts from its result, and a complaint on it holds both", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      await backdate(tx, t.electionId, "results_declared_at", "30 days");
      const before = await removeDueElectionRecords(tx);
      expect(before).toMatchObject({ records: 0, nominations: 0, awaitingRerun: 1 });

      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const { byMember } = await rerunOf(tx, rerunId);
      await voteRerun(tx, rerunId, {
        [byMember(t.memberIds.a).id]: 1,
        [byMember(t.memberIds.b).id]: 2,
      });
      // The original was declared a month ago, but the final result is today's.
      expect(await removeDueElectionRecords(tx)).toMatchObject({ records: 0, nominations: 0 });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`SELECT public.remove_election_records(${t.electionId}::uuid)`),
        ),
      ).toBe("EL011");

      // A complaint about the re-run holds the original too.
      ok(await openComplaint(tx, OFFICER, { electionId: rerunId }));
      await backdate(tx, rerunId, "results_declared_at", "8 days");
      expect(await removeDueElectionRecords(tx)).toMatchObject({ records: 0, held: 2 });
      const removal = ok(await getResults(tx, OFFICER, t.electionId)).removal!;
      expect(removal.plan).toEqual({ kind: "held", steps: ["records"] });
      // The original's page names what holds it: its own complaint is none.
      expect(removal.complaint).toBeNull();
      expect(removal.heldBy).toEqual({
        electionId: rerunId,
        title: "Jerusalem HBC: Chairperson re-run",
      });
      expect(ok(await getResults(tx, OFFICER, rerunId)).removal!.heldBy).toBeNull();
    });
  });

  it("removes the original and its re-run together once the final result is a week old", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId: t.electionId, positionId: t.positionId }),
      );
      const { byMember } = await rerunOf(tx, rerunId);
      await voteRerun(tx, rerunId, {
        [byMember(t.memberIds.a).id]: 1,
        [byMember(t.memberIds.b).id]: 2,
      });
      await backdate(tx, t.electionId, "results_declared_at", "9 days");
      await backdate(tx, rerunId, "results_declared_at", "8 days");
      expect(await removeDueElectionRecords(tx)).toMatchObject({ records: 2, failed: 0 });
      // The office holders stay, with their names (D52).
      expect((await officeHolders(tx, t.electionId)).map((h) => h.member_name)).toEqual([
        "Test Candidate B",
        "Test Candidate D",
      ]);
    });
  });
});

describe("who may create a re-run (§7.4)", () => {
  it("lets the election committee and Super Administrators, and no other role", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const t = await tiedElection(tx);
      for (const role of ["MEMBERSHIP_ADMIN", "REGISTRATION_OFFICER"] as StaffRole[]) {
        expect(
          await createRerun(tx, actorWith([role], `test-${role}-228`), {
            electionId: t.electionId,
            positionId: t.positionId,
          }),
        ).toEqual({ ok: false, reason: "forbidden" });
      }
      ok(await createRerun(tx, SUPER, { electionId: t.electionId, positionId: t.positionId }));
    });
  });
});
