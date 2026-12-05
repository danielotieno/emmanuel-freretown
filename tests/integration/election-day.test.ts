import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { schema, type Transaction } from "../../src/db";
import { GLOBAL, type StaffRole } from "../../src/modules/access";
import {
  acceptCandidacy,
  advanceElection,
  checkIn,
  confirmKeyFingerprint,
  confirmPaperTally,
  createElection,
  createRound,
  enterPaperTally,
  findVoters,
  getElection,
  getElectionDay,
  getPaperTally,
  listElectionDay,
  nominate,
  setPublicKey,
  updateElection,
  type ElectionActor,
} from "../../src/modules/elections";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asOwner } from "./staff";
import { testDatabaseUrl } from "./env";

// Election day (#35, database-design.md §7.7, D38, D71, D72) against real Postgres, as
// app_runtime. Every person is synthetic. FWO numbers start 35 and phones +25470035, so they
// can't meet another test file's.

const db = connectTestDrizzle();

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const OFFICER = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-officer-35");
const SECOND = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-second-35");

async function asApp(tx: Transaction) {
  await tx.execute(sql`SET LOCAL ROLE app_runtime`);
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

let counter = 0;

/** An ACTIVE member of Jerusalem (unless named), approved and in the HBC since yesterday. */
async function aMember(tx: Transaction, name = "Test Voter", hbc = "Jerusalem") {
  counter++;
  const n = String(counter).padStart(4, "0");
  // As the owner: app_runtime can't date an approval or a period back (#219).
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ id: string }>(sql`
      WITH m AS (
        INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
        VALUES (${`35${n}`}, ${name}, ${`+25470035${n}`}, 'en', now() - interval '1 day')
        RETURNING id)
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
      SELECT m.id, (SELECT id FROM hbc WHERE name = ${hbc}), now() - interval '1 day' FROM m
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

async function advance(tx: Transaction, electionId: string, to: string) {
  // D58: an HBC or department election closes nominations only after its list check.
  if (to === "NOMINATIONS_CLOSED") await recordTestListCheck(tx, electionId);
  return advanceElection(tx, OFFICER, {
    electionId,
    version: await versionOf(tx, electionId),
    to: to as never,
  });
}

interface Day {
  electionId: string;
  /** The Chairperson, contested by the two candidates. */
  positionId: string;
  /** Candidate ids, in the order nominated. */
  candidates: [string, string];
  /** Three members in the electorate who are not candidates. */
  voters: [string, string, string];
}

/**
 * A Jerusalem HBC election with voting open: two accepted candidates for Chairperson, one
 * (unopposed) for Secretary, and three other voters. A pilot unless `official`; with online
 * voting unless `checkInOnly` (D37's fallback, which needs no key).
 */
async function votingOpen(
  tx: Transaction,
  options: { official?: boolean; checkInOnly?: boolean } = {},
): Promise<Day> {
  const members: string[] = [];
  for (let i = 0; i < 8; i++) members.push(await aMember(tx, `Test Voter ${i}`));
  const roundId = options.official
    ? ok(await createRound(tx, OFFICER, { title: "January 2027" })).roundId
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
        onlineVoting: !options.checkInOnly,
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
        nominatedByMemberId: members[6]!,
        secondedByMemberId: members[7]!,
      }),
    );
    ok(await acceptCandidacy(tx, OFFICER, candidateId));
    return candidateId;
  };
  const candidates: [string, string] = [
    await stand(chair.id, members[0]!),
    await stand(chair.id, members[1]!),
  ];
  await stand(secretary.id, members[2]!);
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
  if (!options.checkInOnly) {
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
  return {
    electionId,
    positionId: chair.id,
    candidates,
    voters: [members[3]!, members[4]!, members[5]!],
  };
}

/** What #34 will write for an online vote: the participation row. */
async function votedOnline(tx: Transaction, electionId: string, memberId: string) {
  await tx.execute(sql`
    INSERT INTO voter_participation (election_id, member_id, channel)
    VALUES (${electionId}, ${memberId}, 'ONLINE')`);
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

async function lastAudit(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ action: string; after: unknown; before: unknown }>(
    sql`SELECT action, before, after FROM audit_entry WHERE entity_id = ${electionId}
         ORDER BY id DESC LIMIT 1`,
  );
  return rows[0]!;
}

describe("check-in (D21, D27, D71, D72, invariant 2)", () => {
  it("records a manual vote once, audited, and refuses the rest at an official election", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx, { official: true });
      const [first, online, deceased] = day.voters;
      const outsider = await aMember(tx, "Test Outsider", "Zion Freretown");

      expect(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: first })).toEqual({
        ok: true,
        alreadyVotedOnline: false,
      });
      expect(await lastAudit(tx, day.electionId)).toMatchObject({
        action: "election.check_in",
        after: { memberId: first, channel: "MANUAL" },
      });
      const { rows } = await tx.execute(sql`
        SELECT channel, recorded_by_user_id, voted_at = now() AS at_db_clock
          FROM voter_participation WHERE member_id = ${first}`);
      expect(rows).toEqual([
        { channel: "MANUAL", recorded_by_user_id: "test-officer-35", at_db_clock: true },
      ]);

      const again = await checkIn(tx, SECOND, { electionId: day.electionId, memberId: first });
      expect(again).toEqual({ ok: false, reason: "already_checked_in" });

      // Voted online: no paper ballot at an official election (D27).
      await votedOnline(tx, day.electionId, online);
      expect(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: online })).toEqual({
        ok: false,
        reason: "already_voted_online",
      });

      // Not in the electorate: not found, and nothing recorded (D72).
      expect(
        await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: outsider }),
      ).toEqual({ ok: false, reason: "not_found" });

      // Marked deceased after the freeze: still in the electorate, no ballot (D71).
      await tx.execute(
        sql`UPDATE member SET status = 'DECEASED', status_reason = 'Test' WHERE id = ${deceased}`,
      );
      expect(
        await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: deceased }),
      ).toEqual({ ok: false, reason: "cannot_vote" });

      expect(ok(await getElectionDay(tx, OFFICER, day.electionId)).turnout).toMatchObject({
        votedOnline: 1,
        checkedIn: 1,
        paperAfterOnline: 0,
      });
    });
  });

  it("at a pilot, records that an online voter took a paper ballot, once (D38)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx);
      const [online, paper] = day.voters;
      await votedOnline(tx, day.electionId, online);

      expect(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: online })).toEqual({
        ok: true,
        alreadyVotedOnline: true,
      });
      expect(await lastAudit(tx, day.electionId)).toMatchObject({
        action: "election.pilot_paper_check_in",
        after: { memberId: online },
      });
      expect(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: online })).toEqual({
        ok: false,
        reason: "already_checked_in",
      });
      // One participation row still (invariant 2).
      const { rows } = await tx.execute(
        sql`SELECT channel FROM voter_participation WHERE member_id = ${online}`,
      );
      expect(rows).toEqual([{ channel: "ONLINE" }]);

      ok(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: paper }));
      expect(ok(await getElectionDay(tx, OFFICER, day.electionId)).turnout).toMatchObject({
        votedOnline: 1,
        checkedIn: 1,
        paperAfterOnline: 1,
      });
    });
  });

  it("works with check-in only, and only while voting is open (D37's fallback)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx, { checkInOnly: true });
      const [first, second] = day.voters;
      ok(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: first }));
      // No online participation in an election without online voting, even from SQL.
      expect(await sqlState(tx, () => votedOnline(tx, day.electionId, second))).toBe("EL005");

      ok(await advance(tx, day.electionId, "VOTING_CLOSED"));
      expect(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: second })).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO voter_participation (election_id, member_id, channel, recorded_by_user_id)
            VALUES (${day.electionId}, ${second}, 'MANUAL', 'test-officer-35')`),
        ),
      ).toBe("EL001");
    });
  });

  it("never changes: the app can't update or delete participation, nor misuse the pilot table", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx, { official: true });
      const [first, second] = day.voters;
      ok(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: first }));
      for (const statement of [
        sql`UPDATE voter_participation SET channel = 'ONLINE', recorded_by_user_id = NULL
             WHERE member_id = ${first}`,
        sql`DELETE FROM voter_participation WHERE member_id = ${first}`,
        sql`DELETE FROM pilot_paper_checkin WHERE member_id = ${first}`,
      ]) {
        expect(await sqlState(tx, () => tx.execute(statement))).toBe("42501");
      }
      // A second row for the same member is the primary key's refusal.
      expect(await sqlState(tx, () => votedOnline(tx, day.electionId, first))).toBe("23505");
      // Not a pilot, and not an online voter: no pilot paper check-in.
      await votedOnline(tx, day.electionId, second);
      for (const memberId of [first, second]) {
        expect(
          await sqlState(tx, () =>
            tx.execute(sql`
              INSERT INTO pilot_paper_checkin (election_id, member_id, recorded_by_user_id)
              VALUES (${day.electionId}, ${memberId}, 'test-officer-35')`),
          ),
        ).toBe("EL001");
      }
    });
  });
});

describe("findVoters (D31, D72, rule 2)", () => {
  it("finds only the electorate, by FWO number or name, with each member's state", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx);
      const [checkedIn, online] = day.voters;
      await aMember(tx, "Test Voter Outsider", "Zion Freretown");
      ok(await checkIn(tx, OFFICER, { electionId: day.electionId, memberId: checkedIn }));
      await votedOnline(tx, day.electionId, online);

      const byName = ok(
        await findVoters(tx, OFFICER, { electionId: day.electionId, query: "test voter" }),
      );
      expect(byName.total).toBe(8);
      expect(byName.voters.some((v) => v.fullName === "Test Voter Outsider")).toBe(false);
      const state = (id: string) => byName.voters.find((v) => v.memberId === id)?.state;
      expect([state(checkedIn), state(online), state(day.voters[2])]).toEqual([
        "checked_in",
        "voted_online",
        "not_voted",
      ]);
      // Names and FWO numbers only: never a phone.
      expect(Object.keys(byName.voters[0]!).sort()).toEqual(
        ["canVote", "fullName", "fwoNumber", "memberId", "state"].sort(),
      );

      const { rows } = await tx.execute<{ fwo_number: string }>(
        sql`SELECT fwo_number FROM member WHERE id = ${online}`,
      );
      const byFwo = ok(
        await findVoters(tx, OFFICER, {
          electionId: day.electionId,
          query: `00${rows[0]!.fwo_number}`,
        }),
      );
      expect(byFwo.voters.map((v) => v.memberId)).toEqual([online]);

      // The search is recorded with its number of results, never the terms (D31).
      const audited = await tx.execute<{ after: unknown }>(sql`
        SELECT after FROM audit_entry
         WHERE action = 'member.search' AND actor_id = 'test-officer-35' ORDER BY id`);
      expect(audited.rows).toEqual([{ after: { results: 8 } }, { after: { results: 1 } }]);

      expect(await findVoters(tx, OFFICER, { electionId: day.electionId, query: "a" })).toEqual({
        ok: false,
        reason: "invalid",
      });
      ok(await advance(tx, day.electionId, "VOTING_CLOSED"));
      expect(
        await findVoters(tx, OFFICER, { electionId: day.electionId, query: "test voter" }),
      ).toEqual({ ok: false, reason: "wrong_status" });
    });
  });
});

describe("paper totals (D72, E3)", () => {
  it("are entered by one officer after voting closes and confirmed by another, then final", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx);
      const [a, b] = day.candidates;
      const { electionId, positionId } = day;
      ok(await checkIn(tx, OFFICER, { electionId, memberId: day.voters[0] }));
      const totals = { votes: { [a]: 5, [b]: 3 }, abstentions: 1, spoilt: 2 };

      expect(await enterPaperTally(tx, OFFICER, { electionId, positionId, totals })).toEqual({
        ok: false,
        reason: "wrong_status",
      });
      ok(await advance(tx, electionId, "VOTING_CLOSED"));

      // Only the contested position is listed (E3).
      const empty = ok(await getPaperTally(tx, OFFICER, electionId));
      expect(empty.positions.map((p) => p.title)).toEqual(["Chairperson"]);
      expect(empty.positions[0]).toMatchObject({ entered: false, ballots: null, confirmed: false });

      const refused = async (changed: object, position = positionId) =>
        enterPaperTally(tx, OFFICER, {
          electionId,
          positionId: position,
          totals: { ...totals, ...changed },
        });
      expect(await refused({ votes: { [a]: 5 } })).toMatchObject({ reason: "incomplete" });
      expect(await refused({ votes: { [a]: 5, [b]: -1 } })).toMatchObject({ reason: "invalid" });
      expect(await refused({ spoilt: 1.5 })).toMatchObject({ reason: "invalid" });
      const positions = ok(await getElection(tx, OFFICER, electionId)).election.positions;
      const secretary = positions.find((p) => p.title === "Secretary")!;
      expect(
        await refused({ votes: { [secretary.candidates[0]!.id]: 1 } }, secretary.id),
      ).toMatchObject({ reason: "unopposed" });
      expect(await confirmPaperTally(tx, SECOND, { electionId, positionId, seen: totals })).toEqual(
        {
          ok: false,
          reason: "nothing_entered",
        },
      );

      expect(await enterPaperTally(tx, OFFICER, { electionId, positionId, totals })).toEqual({
        ok: true,
        ballots: 11,
      });
      // Entered again before confirmation: the earlier figures stay in the audit entry.
      const corrected = { ...totals, votes: { [a]: 6, [b]: 3 } };
      ok(await enterPaperTally(tx, OFFICER, { electionId, positionId, totals: corrected }));
      expect(await lastAudit(tx, electionId)).toMatchObject({
        action: "election.enter_paper_tally",
        before: { positionId, votes: { [a]: 5, [b]: 3 }, abstentions: 1, spoilt: 2 },
        after: { positionId, votes: { [a]: 6, [b]: 3 }, abstentions: 1, spoilt: 2 },
      });

      // Two different officers (D72), in the module and in the database.
      expect(
        await confirmPaperTally(tx, OFFICER, { electionId, positionId, seen: corrected }),
      ).toEqual({ ok: false, reason: "same_officer" });
      // The second officer checked the first figures, which were entered again since: nothing
      // is confirmed, so nobody confirms totals they never saw.
      expect(await confirmPaperTally(tx, SECOND, { electionId, positionId, seen: totals })).toEqual(
        {
          ok: false,
          reason: "stale",
        },
      );
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE paper_tally SET confirmed_by_user_id = 'test-officer-35'
                          WHERE position_id = ${positionId}`),
        ),
      ).toBe("23514");

      ok(await confirmPaperTally(tx, SECOND, { electionId, positionId, seen: corrected }));
      expect(await lastAudit(tx, electionId)).toMatchObject({
        action: "election.confirm_paper_tally",
        after: { positionId },
      });
      const seen = ok(await getPaperTally(tx, SECOND, electionId));
      expect(seen.positions[0]).toMatchObject({
        abstentions: 1,
        spoilt: 2,
        ballots: 12,
        entered: true,
        enteredByYou: false,
        confirmed: true,
      });
      expect(seen.positions[0]!.candidates.map((c) => c.votes).sort()).toEqual([3, 6]);
      expect(seen.turnout).toMatchObject({ checkedIn: 1 });

      // Final: not entered again, not confirmed again, not changed or deleted from SQL.
      expect(await enterPaperTally(tx, SECOND, { electionId, positionId, totals })).toEqual({
        ok: false,
        reason: "confirmed",
      });
      expect(
        await confirmPaperTally(tx, SECOND, { electionId, positionId, seen: corrected }),
      ).toEqual({
        ok: false,
        reason: "confirmed",
      });
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE paper_tally SET votes = 99 WHERE position_id = ${positionId}`),
        ),
      ).toBe("EL001");
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`DELETE FROM paper_tally WHERE position_id = ${positionId}`),
        ),
      ).toBe("42501");
    });
  });

  it("take a line only for an accepted candidate of the position, even from SQL", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const day = await votingOpen(tx, { checkInOnly: true });
      ok(await advance(tx, day.electionId, "VOTING_CLOSED"));
      const positions = ok(await getElection(tx, OFFICER, day.electionId)).election.positions;
      const secretary = positions.find((p) => p.title === "Secretary")!;
      const insert = (positionId: string, candidateId: string) =>
        sqlState(tx, () =>
          tx.execute(sql`
            INSERT INTO paper_tally (election_id, position_id, line, candidate_id, votes, entered_by_user_id)
            VALUES (${day.electionId}, ${positionId}, 'CANDIDATE', ${candidateId}, 1, 'test-officer-35')`),
        );
      // Another position's candidate: the trigger refuses it (and the composite foreign key would).
      expect(await insert(day.positionId, secretary.candidates[0]!.id)).toBe("EL001");
      // An unopposed position has no tally (E3).
      expect(await insert(secretary.id, secretary.candidates[0]!.id)).toBe("EL001");
      expect(await insert(day.positionId, day.candidates[0])).toBeNull();
    });
  });
});

describe("authorisation for every role/action pair (rule 1, D72)", () => {
  // Election day is for Election Committee Members only: a Super Administrator is no election
  // officer (ADR 0004 §5). Only "forbidden" is checked, since an allowed actor may still be
  // refused for the state of the election.
  const ROLES: (StaffRole | "none")[] = [
    "ELECTION_COMMITTEE_MEMBER",
    "SUPER_ADMIN",
    "MEMBERSHIP_ADMIN",
    "REGISTRATION_OFFICER",
    "none",
  ];
  const unknown = "00000000-0000-4000-8000-000000000035";
  const ACTIONS: [string, (tx: Transaction, a: ElectionActor) => Promise<unknown>][] = [
    ["listElectionDay", (tx, a) => listElectionDay(tx, a)],
    ["getElectionDay", (tx, a) => getElectionDay(tx, a, unknown)],
    ["findVoters", (tx, a) => findVoters(tx, a, { electionId: unknown, query: "test" })],
    ["checkIn", (tx, a) => checkIn(tx, a, { electionId: unknown, memberId: unknown })],
    ["getPaperTally", (tx, a) => getPaperTally(tx, a, unknown)],
    [
      "enterPaperTally",
      (tx, a) =>
        enterPaperTally(tx, a, {
          electionId: unknown,
          positionId: unknown,
          totals: { votes: {}, abstentions: 0, spoilt: 0 },
        }),
    ],
    [
      "confirmPaperTally",
      (tx, a) =>
        confirmPaperTally(tx, a, {
          electionId: unknown,
          positionId: unknown,
          seen: { votes: {}, abstentions: 0, spoilt: 0 },
        }),
    ],
  ];
  for (const role of ROLES) {
    it(`${role}`, async () => {
      await rolledBack(db, async (tx) => {
        await asApp(tx);
        const actor = actorWith(role === "none" ? [] : [role], "test-roles-35");
        for (const [name, run] of ACTIONS) {
          const result = (await run(tx, actor)) as { ok: boolean; reason?: string };
          const forbidden = !result.ok && result.reason === "forbidden";
          expect(forbidden, name).toBe(role !== "ELECTION_COMMITTEE_MEMBER");
        }
      });
    });
  }
});

describe("the race between an online vote and a check-in (invariant 2)", () => {
  // Two connections, so the setup is committed, and removed afterwards as the owner.
  async function race(isPilot: boolean) {
    const connect = async () => {
      const client = new Client({ connectionString: testDatabaseUrl() });
      await client.connect();
      return client;
    };
    const [owner, voting, desk] = [await connect(), await connect(), await connect()];
    let electionId: string | undefined;
    let roundId: string | undefined;
    let memberId: string | undefined;
    try {
      const fwo = isPilot ? "359001" : "359002";
      const member = await owner.query<{ id: string }>(
        `WITH m AS (
           INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
           VALUES ($1, 'Test Voter', $2, 'en', now() - interval '1 day') RETURNING id)
         INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
         SELECT m.id, (SELECT id FROM hbc WHERE name = 'Jerusalem'), now() - interval '1 day'
           FROM m RETURNING member_id AS id`,
        [fwo, `+254700${fwo}`],
      );
      memberId = member.rows[0]!.id;
      if (!isPilot) {
        const round = await owner.query<{ id: string }>(
          `INSERT INTO election_round (title, created_by_user_id)
           VALUES ('Race test 35', 'test-35') RETURNING id`,
        );
        roundId = round.rows[0]!.id;
      }
      const created = await owner.query<{ id: string }>(
        `INSERT INTO election (is_pilot, round_id, title, scope_type, hbc_id, created_by_user_id)
         VALUES ($1, $2, 'Race test 35', 'HBC', (SELECT id FROM hbc WHERE name = 'Jerusalem'),
                 'test-35') RETURNING id`,
        [isPilot, roundId ?? null],
      );
      electionId = created.rows[0]!.id;
      // Check-in only would refuse the online row, so the key is set as the owner would never
      // do it in life: the triggers still run the lifecycle one step at a time.
      const key = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]);
      for (const statement of [
        `UPDATE election SET voting_opens_at = now() - interval '1 hour',
                             voting_closes_at = now() + interval '1 hour' WHERE id = $1`,
        `UPDATE election SET status = 'NOMINATIONS_OPEN' WHERE id = $1`,
        // D58: the list check before nominations close (#139).
        `INSERT INTO election_list_check (election_id, signer_name, signer_role, signed_on,
                                          recorded_by_user_id)
         VALUES ($1, 'Test Signer', 'HBC_CHAIR', (now() AT TIME ZONE 'Africa/Nairobi')::date,
                 'test-35')`,
        `UPDATE election SET status = 'NOMINATIONS_CLOSED' WHERE id = $1`,
      ]) {
        await owner.query(statement, [electionId]);
      }
      await owner.query(`UPDATE election SET public_key = $2 WHERE id = $1`, [electionId, key]);
      await owner.query(
        `UPDATE election SET key_confirmed_by_user_id = 'test-35', key_confirmed_at = now()
          WHERE id = $1`,
        [electionId],
      );
      await owner.query(`UPDATE election SET status = 'VOTING_OPEN' WHERE id = $1`, [electionId]);

      // The online vote records its participation and hasn't committed yet.
      await voting.query("BEGIN");
      await voting.query("SET LOCAL ROLE app_runtime");
      await voting.query(
        `INSERT INTO voter_participation (election_id, member_id, channel)
         VALUES ($1, $2, 'ONLINE')`,
        [electionId, memberId],
      );

      // The officer checks the same member in, as the app: it waits for the vote, then sees it.
      await desk.query("SET ROLE app_runtime");
      await desk.query("SET lock_timeout = '10s'");
      const checking = checkIn(drizzle(desk, { schema }), OFFICER, { electionId, memberId });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await voting.query("COMMIT");
      const result = await checking;

      const rows = await owner.query(
        `SELECT channel FROM voter_participation WHERE election_id = $1 AND member_id = $2`,
        [electionId, memberId],
      );
      expect(rows.rows).toEqual([{ channel: "ONLINE" }]);
      return result;
    } finally {
      await voting.query("ROLLBACK").catch(() => undefined);
      if (electionId) {
        for (const table of [
          "pilot_paper_checkin",
          "voter_participation",
          "electorate_entry",
          "election_list_check",
        ]) {
          await owner.query(`DELETE FROM ${table} WHERE election_id = $1`, [electionId]);
        }
        await owner.query(
          `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
            WHERE entity_id = $1`,
          [electionId],
        );
        await owner.query("DELETE FROM position WHERE election_id = $1", [electionId]);
        await owner.query("DELETE FROM election WHERE id = $1", [electionId]);
      }
      if (roundId) await owner.query("DELETE FROM election_round WHERE id = $1", [roundId]);
      if (memberId) {
        await owner.query("DELETE FROM member_hbc_assignment WHERE member_id = $1", [memberId]);
        await owner.query("DELETE FROM member WHERE id = $1", [memberId]);
      }
      await Promise.all([owner.end(), voting.end(), desk.end()]);
    }
  }

  it("refuses the check-in at an official election: the member voted online", async () => {
    expect(await race(false)).toEqual({ ok: false, reason: "already_voted_online" });
  });

  it("at a pilot, records the paper ballot beside the online vote (D38)", async () => {
    expect(await race(true)).toEqual({ ok: true, alreadyVotedOnline: true });
  });
});
