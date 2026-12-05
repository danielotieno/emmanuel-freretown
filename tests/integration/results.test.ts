import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../../src/db";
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
  getOnlineTally,
  getResults,
  nominate,
  recordKeyDestroyed,
  setPublicKey,
  updateElection,
  writeBallotExport,
  type ElectionActor,
} from "../../src/modules/elections";
import { readBallotExport } from "../../src/modules/elections/ballot-export";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asOwner } from "./staff";

// Results (#36, database-design.md §7.9, ADR 0004 §3, §7, D38, D52, D53) against real Postgres,
// as app_runtime. Every person is synthetic. FWO numbers start 36 and phones +25470036, so they
// can't meet another test file's.

const db = connectTestDrizzle();

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const OFFICER = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-officer-36");
const SECOND = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-second-36");
const SUPER = actorWith(["SUPER_ADMIN"], "test-super-36");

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
  // As the owner: app_runtime can't date an approval or a period back (#219).
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ id: string }>(sql`
      WITH m AS (
        INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
        VALUES (${`36${n}`}, ${name}, ${`+25470036${n}`}, 'en', now() - interval '1 day')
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

async function audits(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ action: string; after: Record<string, unknown> | null }>(
    sql`SELECT action, after FROM audit_entry WHERE entity_id = ${electionId} ORDER BY id`,
  );
  return rows;
}

async function statuses(tx: Transaction, ids: string[]) {
  const { rows } = await tx.execute<{ id: string; status: string }>(
    sql`SELECT id, status FROM candidate WHERE id IN ${sql.raw(`(${ids.map((i) => `'${i}'`).join(",")})`)}`,
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.status]));
}

interface Closed {
  electionId: string;
  /** The Chairperson: three candidates, a, b and c. */
  positionId: string;
  candidates: [string, string, string];
  /** The Secretary's only candidate: unopposed (E3). */
  unopposed: string;
  /** The Treasurer, with no candidate: vacant. */
}

/**
 * A Jerusalem HBC election, voted and closed: three candidates for Chairperson, one for
 * Secretary, none for the rest. Two members voted online (two ballots in the cast box, of no
 * particular content: the offline tool reads them, not this), one of them also on paper at a
 * pilot, and one member was checked in. A pilot unless `official`.
 */
async function votedAndClosed(tx: Transaction, official = false): Promise<Closed> {
  const members: string[] = [];
  for (let i = 0; i < 9; i++) members.push(await aMember(tx, `Test Voter ${i}`));
  const roundId = official
    ? ok(await createRound(tx, OFFICER, { title: "January 2027 (test)" })).roundId
    : null;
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
        votingOpensAt: new Date(Date.now() - 3_600_000),
        votingClosesAt: new Date(Date.now() + 3_600_000),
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
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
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
  ok(await advance(tx, electionId, "VOTING_OPEN"));
  for (const [i, memberId] of [members[4]!, members[5]!].entries()) {
    await tx.execute(sql`
      INSERT INTO voter_participation (election_id, member_id, channel)
      VALUES (${electionId}, ${memberId}, 'ONLINE')`);
    await tx.execute(
      sql`SELECT public.cast_ballot(${electionId}::uuid, ${Buffer.from(`ballot ${i}`)})`,
    );
  }
  ok(await checkIn(tx, OFFICER, { electionId, memberId: members[6]! }));
  if (!official) ok(await checkIn(tx, OFFICER, { electionId, memberId: members[4]! }));
  ok(await advance(tx, electionId, "VOTING_CLOSED"));
  return { electionId, positionId: chair.id, candidates, unopposed };
}

/** Enters a position's paper totals as OFFICER and confirms them as SECOND. */
async function paper(tx: Transaction, e: Closed, votes: [number, number, number]) {
  const [a, b, c] = e.candidates;
  const totals = {
    votes: { [a]: votes[0], [b]: votes[1], [c]: votes[2] },
    abstentions: 1,
    spoilt: 1,
  };
  ok(await enterPaperTally(tx, OFFICER, { ...e, totals }));
  ok(await confirmPaperTally(tx, SECOND, { ...e, seen: totals }));
}

/** Enters a position's online totals as OFFICER and confirms them as SECOND. */
async function online(tx: Transaction, e: Closed, votes: [number, number, number]) {
  const [a, b, c] = e.candidates;
  const totals = { votes: { [a]: votes[0], [b]: votes[1], [c]: votes[2] }, abstentions: 0 };
  ok(await enterOnlineTally(tx, OFFICER, { ...e, totals }));
  ok(await confirmOnlineTally(tx, SECOND, { ...e, seen: totals }));
}

describe("an official election's results (§7.9)", () => {
  it("exports the ballots, takes online and paper totals, then tallies and declares", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await votedAndClosed(tx, true);
      const { electionId } = e;
      const [a, b, c] = e.candidates;

      // Online ballots beside online participation (D57), and the export for the offline tally.
      const view = ok(await getOnlineTally(tx, OFFICER, electionId));
      expect(view).toMatchObject({ ballots: 2, sealed: false, editable: true, comparison: null });
      expect(view.turnout).toMatchObject({ votedOnline: 2, checkedIn: 1 });
      expect(view.positions.map((p) => p.title)).toEqual(["Chairperson"]);
      const { export: file } = ok(await exportBallots(tx, OFFICER, electionId));
      const read = readBallotExport(writeBallotExport(file));
      expect(read).toMatchObject({ electionId, title: "Jerusalem HBC", onlineParticipation: 2 });
      expect(read.positions).toHaveLength(1);
      expect(read.positions[0]!.candidates.map((x) => x.id).sort()).toEqual([a, b, c].sort());
      expect(read.ballots.map((x) => Buffer.from(x).toString()).sort()).toEqual([
        "ballot 0",
        "ballot 1",
      ]);
      expect((await audits(tx, electionId)).at(-1)).toMatchObject({
        action: "election.export_ballots",
        after: { ballots: 2 },
      });

      // Neither tally alone is enough to tally an official election with online voting.
      expect(await advance(tx, electionId, "TALLIED")).toEqual({
        ok: false,
        reason: "totals_pending",
      });
      await paper(tx, e, [4, 3, 0]);
      expect(ok(await getResults(tx, SUPER, electionId)).progress).toEqual({
        contested: 1,
        paperConfirmed: 1,
        onlineConfirmed: 0,
      });
      expect(await advance(tx, electionId, "TALLIED")).toEqual({
        ok: false,
        reason: "totals_pending",
      });
      // The guard refuses it from SQL too (EL010).
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election SET status = 'TALLIED' WHERE id = ${electionId}`),
        ),
      ).toBe("EL010");

      // Online totals: two officers, as on paper.
      const totals = { votes: { [a]: 0, [b]: 2, [c]: 0 }, abstentions: 0 };
      ok(await enterOnlineTally(tx, OFFICER, { ...e, totals }));
      // The audit log is the Super Administrator's: the ballots only, never the votes (D57).
      const entered = (await audits(tx, electionId)).at(-1)!;
      expect(entered).toEqual({
        action: "election.enter_online_tally",
        after: { positionId: e.positionId, ballots: 2 },
      });
      expect(await confirmOnlineTally(tx, OFFICER, { ...e, seen: totals })).toEqual({
        ok: false,
        reason: "same_officer",
      });
      expect(
        await confirmOnlineTally(tx, SECOND, {
          ...e,
          seen: { ...totals, abstentions: 1 },
        }),
      ).toEqual({ ok: false, reason: "stale" });
      ok(await confirmOnlineTally(tx, SECOND, { ...e, seen: totals }));
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE online_tally SET votes = 9 WHERE position_id = ${e.positionId}`),
        ),
      ).toBe("EL001");

      // The tally: 4 + 0 for a, 3 + 2 for b. Online and paper together elect b.
      ok(await advance(tx, electionId, "TALLIED", SUPER));
      const tallied = ok(await getResults(tx, SUPER, electionId));
      const chair = tallied.results!.find((r) => r.title === "Chairperson")!;
      expect(chair.outcome).toEqual({ kind: "elected", elected: b });
      expect(chair.candidates.find((x) => x.candidateId === b)).toMatchObject({
        paper: 3,
        online: 2,
        total: 5,
      });
      expect(chair.abstentions).toBe(1);
      expect(tallied.results!.find((r) => r.title === "Secretary")!.outcome).toEqual({
        kind: "unopposed",
        elected: e.unopposed,
      });
      expect(tallied.results!.find((r) => r.title === "Treasurer")!.outcome).toEqual({
        kind: "vacant",
      });
      // Totals are fixed once tallied.
      expect(await enterOnlineTally(tx, OFFICER, { ...e, totals })).toMatchObject({
        reason: "wrong_status",
      });
      expect(await statuses(tx, [a, b, c, e.unopposed])).toEqual({
        [a]: "ACCEPTED",
        [b]: "ACCEPTED",
        [c]: "ACCEPTED",
        [e.unopposed]: "ACCEPTED",
      });

      // The declaration: outcomes, the final result's date and the turnout (D53).
      ok(await advance(tx, electionId, "RESULTS_DECLARED"));
      expect(await statuses(tx, [a, b, c, e.unopposed])).toEqual({
        [a]: "NOT_ELECTED",
        [b]: "ELECTED",
        [c]: "NOT_ELECTED",
        [e.unopposed]: "ELECTED",
      });
      const declared = ok(await getResults(tx, OFFICER, electionId));
      expect(declared.resultsDeclaredAt).toBeInstanceOf(Date);
      expect(declared.turnout).toEqual({
        eligible: 9,
        votedOnline: 2,
        votedManual: 1,
        votedBoth: null,
      });
      const entry = (await audits(tx, electionId)).at(-1)!;
      expect(entry).toMatchObject({
        action: "election.declare_results",
        after: {
          status: "RESULTS_DECLARED",
          turnout: { eligible: 9, votedOnline: 2, votedManual: 1, votedBoth: null },
        },
      });
      // Outcomes as candidate ids, never a vote count (D52).
      expect(JSON.stringify(entry.after)).not.toMatch(/"votes"/);
    });
  });

  it("ties the candidates who share the most votes (3 + 0, 1 + 2, 2 + 0)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await votedAndClosed(tx, true);
      const [a, b, c] = e.candidates;
      await paper(tx, e, [3, 1, 2]);
      await online(tx, e, [0, 2, 0]);
      ok(await advance(tx, e.electionId, "TALLIED"));
      ok(await advance(tx, e.electionId, "RESULTS_DECLARED"));
      expect(await statuses(tx, [a, b, c])).toEqual({
        [a]: "TIED",
        [b]: "TIED",
        [c]: "NOT_ELECTED",
      });
    });
  });

  it("can't set the final result's date, nor skip the tally, from SQL", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await votedAndClosed(tx, true);
      expect(
        await sqlState(tx, () =>
          tx.execute(
            sql`UPDATE election SET results_declared_at = now() WHERE id = ${e.electionId}`,
          ),
        ),
      ).toBe("42501");
      expect(
        await sqlState(tx, () =>
          tx.execute(
            sql`UPDATE election SET status = 'RESULTS_DECLARED' WHERE id = ${e.electionId}`,
          ),
        ),
      ).toBe("EL001");
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`INSERT INTO election_turnout (election_id, eligible, voted_online, voted_manual)
                         VALUES (${e.electionId}, 0, 0, 0)`),
        ),
      ).toBe("42501");
    });
  });
});

describe("a pilot's results (D38, invariant 7, Q27)", () => {
  it("seals the online side until the paper result is declared, then compares it with paper", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await votedAndClosed(tx);
      const { electionId } = e;
      const [a, b, c] = e.candidates;

      // Sealed: no export, no online totals, nothing online shown; the count is allowed (D57).
      const sealedView = ok(await getOnlineTally(tx, OFFICER, electionId));
      expect(sealedView).toMatchObject({
        ballots: 2,
        sealed: true,
        editable: false,
        positions: [],
        comparison: null,
      });
      expect(await exportBallots(tx, OFFICER, electionId)).toEqual({
        ok: false,
        reason: "sealed",
      });
      const totals = { votes: { [a]: 1, [b]: 1, [c]: 0 }, abstentions: 0 };
      expect(await enterOnlineTally(tx, OFFICER, { ...e, totals })).toMatchObject({
        reason: "wrong_status",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO online_tally (election_id, position_id, line, votes, entered_by_user_id)
            VALUES (${electionId}, ${e.positionId}, 'ABSTAIN', 0, 'test')`),
        ),
      ).toBe("EL001");

      // Paper alone tallies and declares a pilot: a elected on paper.
      await paper(tx, e, [5, 2, 1]);
      ok(await advance(tx, electionId, "TALLIED"));
      ok(await advance(tx, electionId, "RESULTS_DECLARED"));
      expect(await statuses(tx, [a, b, c])).toEqual({
        [a]: "ELECTED",
        [b]: "NOT_ELECTED",
        [c]: "NOT_ELECTED",
      });
      expect(ok(await getResults(tx, SUPER, electionId)).turnout).toEqual({
        eligible: 9,
        votedOnline: 2,
        votedManual: 1,
        votedBoth: 1,
      });

      // Unsealed: export and online totals, with the standing candidates now ELECTED or not.
      const { export: file } = ok(await exportBallots(tx, OFFICER, electionId));
      expect(file.positions[0]!.candidates).toHaveLength(3);
      const open = ok(await getOnlineTally(tx, OFFICER, electionId));
      expect(open).toMatchObject({ sealed: false, editable: true, comparison: [] });
      await online(tx, e, [0, 2, 0]);

      // The comparison: online puts b first, paper elected a, so they don't agree.
      const compared = ok(await getOnlineTally(tx, OFFICER, electionId));
      expect(compared.comparison).toHaveLength(1);
      expect(compared.comparison![0]).toMatchObject({
        title: "Chairperson",
        online: { kind: "elected", elected: b },
        paper: { kind: "elected", elected: a },
        agree: false,
        ballots: { online: 2, paper: 10 },
      });
      // The online result never changes who was elected (D52).
      expect(await statuses(tx, [a, b])).toEqual({ [a]: "ELECTED", [b]: "NOT_ELECTED" });
      // And a Super Administrator sees the paper result alone.
      const forSuper = ok(await getResults(tx, SUPER, electionId));
      expect(
        forSuper.results!.find((r) => r.title === "Chairperson")!.candidates.map((x) => x.online),
      ).toEqual([null, null, null]);
    });
  });

  it("agrees when the same candidate wins, however the counts differ", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await votedAndClosed(tx);
      await paper(tx, e, [5, 2, 1]);
      ok(await advance(tx, e.electionId, "TALLIED"));
      ok(await advance(tx, e.electionId, "RESULTS_DECLARED"));
      await online(tx, e, [2, 0, 0]);
      const compared = ok(await getOnlineTally(tx, OFFICER, e.electionId));
      expect(compared.comparison![0]!.agree).toBe(true);
    });
  });
});

describe("the key's destruction (ADR 0004 §7)", () => {
  it("is recorded once, only after the results are declared", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const e = await votedAndClosed(tx);
      const { electionId } = e;
      expect(await recordKeyDestroyed(tx, OFFICER, { electionId })).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      await paper(tx, e, [1, 0, 0]);
      ok(await advance(tx, electionId, "TALLIED"));
      ok(await advance(tx, electionId, "RESULTS_DECLARED"));
      ok(await recordKeyDestroyed(tx, OFFICER, { electionId }));
      expect((await audits(tx, electionId)).at(-1)).toMatchObject({
        action: "election.destroy_key",
      });
      expect(
        ok(await getOnlineTally(tx, OFFICER, electionId)).election.keyDestroyedAt,
      ).toBeInstanceOf(Date);
      expect(await recordKeyDestroyed(tx, SECOND, { electionId })).toEqual({
        ok: false,
        reason: "already_recorded",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election SET key_destroyed_by_user_id = 'x', key_destroyed_at = now()
                          WHERE id = ${electionId}`),
        ),
      ).toBe("EL001");
    });
  });
});

describe("authorisation for every role/action pair (rule 1, §7.4)", () => {
  const ROLES: (StaffRole | "none")[] = [
    "ELECTION_COMMITTEE_MEMBER",
    "SUPER_ADMIN",
    "MEMBERSHIP_ADMIN",
    "REGISTRATION_OFFICER",
    "none",
  ];
  const unknown = "00000000-0000-4000-8000-000000000036";
  const ACTIONS: [
    string,
    StaffRole[],
    (tx: Transaction, a: ElectionActor) => Promise<{ ok: boolean; reason?: string }>,
  ][] = [
    // The tally and the declaration: committee or Super Administrator.
    [
      "tally",
      ["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"],
      (tx, a) => advanceElection(tx, a, { electionId: unknown, version: 0, to: "TALLIED" }),
    ],
    [
      "declare",
      ["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"],
      (tx, a) =>
        advanceElection(tx, a, { electionId: unknown, version: 0, to: "RESULTS_DECLARED" }),
    ],
    [
      "getResults",
      ["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"],
      (tx, a) => getResults(tx, a, unknown),
    ],
    // The online side and the key: the committee alone (ADR 0004 §5).
    ["getOnlineTally", ["ELECTION_COMMITTEE_MEMBER"], (tx, a) => getOnlineTally(tx, a, unknown)],
    ["exportBallots", ["ELECTION_COMMITTEE_MEMBER"], (tx, a) => exportBallots(tx, a, unknown)],
    [
      "enterOnlineTally",
      ["ELECTION_COMMITTEE_MEMBER"],
      (tx, a) =>
        enterOnlineTally(tx, a, {
          electionId: unknown,
          positionId: unknown,
          totals: { votes: {}, abstentions: 0 },
        }),
    ],
    [
      "confirmOnlineTally",
      ["ELECTION_COMMITTEE_MEMBER"],
      (tx, a) =>
        confirmOnlineTally(tx, a, {
          electionId: unknown,
          positionId: unknown,
          seen: { votes: {}, abstentions: 0 },
        }),
    ],
    [
      "recordKeyDestroyed",
      ["ELECTION_COMMITTEE_MEMBER"],
      (tx, a) => recordKeyDestroyed(tx, a, { electionId: unknown }),
    ],
  ];
  for (const role of ROLES) {
    it(`${role}`, async () => {
      await rolledBack(db, async (tx) => {
        await asApp(tx);
        const actor = actorWith(role === "none" ? [] : [role], "test-roles-36");
        for (const [name, allowed, run] of ACTIONS) {
          const result = await run(tx, actor);
          const forbidden = !result.ok && result.reason === "forbidden";
          expect(forbidden, name).toBe(role === "none" || !allowed.includes(role));
        }
      });
    });
  }
});
