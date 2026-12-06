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
  findVoterResults,
  anyOfficialResults,
  getElection,
  nominate,
  removeDueElectionRecords,
  updateElection,
  type ElectionActor,
  type ElectionScope,
  type MemberElectionResult,
  type VoterSitting,
} from "../../src/modules/elections";
import type { SmsProvider } from "../../src/modules/notifications";
import {
  requestPhoneChallenge,
  verifyPhoneChallenge,
  type OtpPurpose,
} from "../../src/modules/verification";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asOwner } from "./staff";

// Official results on /vote (#228, D57, D80, database-design.md §7.14) against real Postgres, as
// app_runtime. Every person is synthetic. FWO numbers start 57 and phones +25470057, so they
// can't meet another test file's.

const db = connectTestDrizzle();
const OTP_SECRET = "member-results-test-otp-secret";

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const OFFICER = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-officer-57");
const SECOND = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-second-57");

async function asApp(tx: Transaction) {
  await tx.execute(sql`SET LOCAL ROLE app_runtime`);
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

interface Person {
  id: string;
  fwoNumber: string;
  phoneE164: string;
}

let counter = 0;

/** An ACTIVE member with a phone, approved and in the HBC since yesterday (unless `now`). */
async function aMember(
  tx: Transaction,
  name: string,
  options: { hbc?: string; now?: boolean } = {},
): Promise<Person> {
  counter++;
  const n = String(counter).padStart(4, "0");
  const fwoNumber = `57${n}`;
  const phoneE164 = `+25470057${n}`;
  const since = options.now ? sql`now()` : sql`now() - interval '1 day'`;
  // As the owner: app_runtime can't date an approval or a period back (#219).
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ id: string }>(sql`
      WITH m AS (
        INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
        VALUES (${fwoNumber}, ${name}, ${phoneE164}, 'en', ${since})
        RETURNING id)
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
      SELECT m.id, (SELECT id FROM hbc WHERE name = ${options.hbc ?? "Jerusalem"}), ${since} FROM m
      RETURNING member_id AS id`),
  );
  return { id: rows[0]!.id, fwoNumber, phoneE164 };
}

async function versionOf(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ version: number }>(
    sql`SELECT version FROM election WHERE id = ${electionId}`,
  );
  return rows[0]!.version;
}

async function advance(tx: Transaction, electionId: string, to: string) {
  if (to === "NOMINATIONS_CLOSED") await recordTestListCheck(tx, electionId);
  return advanceElection(tx, OFFICER, {
    electionId,
    version: await versionOf(tx, electionId),
    to: to as never,
  });
}

/** Moves an election's declaration back: election_guard sets it and refuses a change. */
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

let ipCounter = 0;

/** A verified token for `phoneE164`, through the real OTP flow with fakes around it. */
async function tokenFor(
  tx: Transaction,
  phoneE164: string,
  purpose: OtpPurpose = "VOTE",
): Promise<string> {
  const sent: string[] = [];
  const provider: SmsProvider = {
    send: async (message) => {
      sent.push(message.text);
      return { outcome: "accepted", messageId: "m" };
    },
    balance: async () => 0,
  };
  const fetch = (async () =>
    new Response(JSON.stringify({ success: true }))) as unknown as typeof globalThis.fetch;
  ipCounter++;
  await tx.execute(sql`DELETE FROM rate_limit_bucket`);
  const request = await requestPhoneChallenge(
    tx,
    {
      phone: phoneE164,
      purpose,
      language: "en",
      ip: `198.51.100.${ipCounter}`,
      turnstileToken: "t",
    },
    { otpSecret: OTP_SECRET, rateLimitSecret: "rl-secret", turnstileSecret: "ts", provider, fetch },
  );
  if (!request.ok) throw new Error(`test code refused: ${request.reason}`);
  const code = /\b([0-9]{6})\b/.exec(sent[0]!)![1]!;
  const result = await verifyPhoneChallenge(
    tx,
    { challengeId: request.challengeId, code },
    OTP_SECRET,
  );
  if (!result.ok) throw new Error("test code not verified");
  return result.token;
}

async function sittingOf(tx: Transaction, person: Person): Promise<VoterSitting> {
  return {
    fwoNumber: person.fwoNumber,
    phone: person.phoneE164,
    token: await tokenFor(tx, person.phoneE164),
  };
}

/** The results `person` sees, after a fresh code. */
async function resultsOf(tx: Transaction, person: Person): Promise<MemberElectionResult[]> {
  return ok(await findVoterResults(tx, await sittingOf(tx, person), OTP_SECRET)).results;
}

async function hbcId(tx: Transaction, name: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM hbc WHERE name = ${name}`);
  return rows[0]!.id;
}

/** Paper votes for one position, confirmed by a second committee member (D72). */
async function paper(
  tx: Transaction,
  electionId: string,
  positionId: string,
  votes: Record<string, number>,
  rest = { abstentions: 0, spoilt: 0 },
) {
  const totals = { votes, ...rest };
  ok(await enterPaperTally(tx, OFFICER, { electionId, positionId, totals }));
  ok(await confirmPaperTally(tx, SECOND, { electionId, positionId, seen: totals }));
}

/**
 * Creates an election in `scope`, check-in only, with each candidate standing for their
 * position, takes it through voting on paper with `votes` per position title, and declares it.
 * A pilot with `pilot`.
 */
async function declared(
  tx: Transaction,
  options: {
    scope: ElectionScope;
    title: string;
    pilot?: boolean;
    candidates?: Record<string, Person[]>;
    votes?: Record<string, { votes: number[]; abstentions?: number; spoilt?: number }>;
    backer: Person;
  },
) {
  const roundId = options.pilot
    ? null
    : ok(await createRound(tx, OFFICER, { title: `${options.title} (test 57)` })).roundId;
  const { electionId } = ok(
    await createElection(tx, OFFICER, { roundId, title: options.title, scope: options.scope }),
  );
  ok(
    await updateElection(tx, OFFICER, {
      electionId,
      version: 0,
      details: {
        onlineVoting: false,
        votingOpensAt: new Date(Date.now() - 3_600_000),
        votingClosesAt: new Date(Date.now() + 3_600_000),
      },
    }),
  );
  ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
  const positions = ok(await getElection(tx, OFFICER, electionId)).election.positions;
  const ids: Record<string, { positionId: string; candidateIds: string[] }> = {};
  for (const [title, people] of Object.entries(options.candidates ?? {})) {
    const position = positions.find((p) => p.title === title)!;
    ids[title] = { positionId: position.id, candidateIds: [] };
    for (const person of people) {
      const { candidateId } = ok(
        await nominate(tx, OFFICER, {
          positionId: position.id,
          memberId: person.id,
          source: "PRE",
          nominatedByMemberId: options.backer.id,
          secondedByMemberId: options.backer.id,
        }),
      );
      ok(await acceptCandidacy(tx, OFFICER, candidateId));
      ids[title].candidateIds.push(candidateId);
    }
  }
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
  ok(await advance(tx, electionId, "VOTING_OPEN"));
  ok(await advance(tx, electionId, "VOTING_CLOSED"));
  for (const [title, v] of Object.entries(options.votes ?? {})) {
    const { positionId, candidateIds } = ids[title]!;
    await paper(
      tx,
      electionId,
      positionId,
      Object.fromEntries(candidateIds.map((id, i) => [id, v.votes[i]!])),
      { abstentions: v.abstentions ?? 0, spoilt: v.spoilt ?? 0 },
    );
  }
  ok(await advance(tx, electionId, "TALLIED"));
  ok(await advance(tx, electionId, "RESULTS_DECLARED"));
  return { electionId, ids };
}

/** Jerusalem HBC: A beats B for Chairperson, D is Secretary unopposed, the rest are vacant. */
async function jerusalem(tx: Transaction) {
  const a = await aMember(tx, "Test Candidate A");
  const b = await aMember(tx, "Test Candidate B");
  const d = await aMember(tx, "Test Candidate D");
  const voter = await aMember(tx, "Test Voter");
  const backer = await aMember(tx, "Test Backer");
  const { electionId } = await declared(tx, {
    scope: { type: "HBC", hbcId: await hbcId(tx, "Jerusalem") },
    title: "Jerusalem HBC",
    candidates: { Chairperson: [a, b], Secretary: [d] },
    votes: { Chairperson: { votes: [5, 3], abstentions: 1, spoilt: 1 } },
    backer,
  });
  return { electionId, a, b, d, voter, backer };
}

describe("official results on /vote (D57, D80)", () => {
  it("shows a member in the electorate each position's outcome, votes and totals", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const j = await jerusalem(tx);
      expect(await anyOfficialResults(tx)).toBe(true);

      const found = ok(await findVoterResults(tx, await sittingOf(tx, j.voter), OTP_SECRET));
      expect(found.voterName).toBe("Test Voter");
      expect(found.results).toHaveLength(1);
      const [result] = found.results;
      expect(result).toMatchObject({
        id: j.electionId,
        title: "Jerusalem HBC",
        isRerun: false,
        countsShown: true,
      });
      expect(result!.positions).toEqual([
        {
          title: "Chairperson",
          outcome: { kind: "elected", name: "Test Candidate A" },
          candidates: [
            { name: "Test Candidate A", votes: 5 },
            { name: "Test Candidate B", votes: 3 },
          ],
          totals: { abstentions: 1, spoilt: 1, ballots: 10 },
        },
        { title: "Vice Chairperson", outcome: { kind: "vacant" }, candidates: null, totals: null },
        {
          title: "Secretary",
          outcome: { kind: "unopposed", name: "Test Candidate D" },
          candidates: null,
          totals: null,
        },
        {
          title: "Assistant Secretary",
          outcome: { kind: "vacant" },
          candidates: null,
          totals: null,
        },
        { title: "Treasurer", outcome: { kind: "vacant" }, candidates: null, totals: null },
      ]);
    });
  });

  it("answers every non-match the same way, and refuses a sitting that isn't valid", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const j = await jerusalem(tx);
      const nothing = { ok: true, voterName: null, results: [] };
      // Another HBC's member, and one who joined Jerusalem after the electorate was frozen.
      const zion = await aMember(tx, "Test Zion", { hbc: "Zion Freretown" });
      const late = await aMember(tx, "Test Late", { now: true });
      expect(await findVoterResults(tx, await sittingOf(tx, zion), OTP_SECRET)).toEqual(nothing);
      expect(await findVoterResults(tx, await sittingOf(tx, late), OTP_SECRET)).toEqual(nothing);
      // Another member's FWO number with this phone.
      const sitting = await sittingOf(tx, j.voter);
      expect(
        await findVoterResults(tx, { ...sitting, fwoNumber: j.a.fwoNumber }, OTP_SECRET),
      ).toEqual(nothing);
      // The token is for this phone, for VOTE only, and never empty.
      expect(await findVoterResults(tx, { ...sitting, phone: j.a.phoneE164 }, OTP_SECRET)).toEqual({
        ok: false,
        reason: "sitting",
      });
      const statusToken = await tokenFor(tx, j.voter.phoneE164, "STATUS_CHECK");
      expect(await findVoterResults(tx, { ...sitting, token: statusToken }, OTP_SECRET)).toEqual({
        ok: false,
        reason: "sitting",
      });
      expect(await findVoterResults(tx, { ...sitting, token: "" }, OTP_SECRET)).toEqual({
        ok: false,
        reason: "sitting",
      });
      // A member who can no longer vote (D71) sees nothing either.
      await asOwner(tx, () =>
        tx.execute(sql`UPDATE member SET status = 'TRANSFERRED_OUT', status_reason = 'Test'
                        WHERE id = ${j.voter.id}`),
      );
      expect(await findVoterResults(tx, await sittingOf(tx, j.voter), OTP_SECRET)).toEqual(nothing);
    });
  });

  it("never shows a pilot's result (D38, D52)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const a = await aMember(tx, "Test Candidate A");
      const b = await aMember(tx, "Test Candidate B");
      const voter = await aMember(tx, "Test Voter");
      await declared(tx, {
        scope: { type: "HBC", hbcId: await hbcId(tx, "Jerusalem") },
        title: "Jerusalem pilot",
        pilot: true,
        candidates: { Chairperson: [a, b] },
        votes: { Chairperson: { votes: [2, 1] } },
        backer: voter,
      });
      expect(await resultsOf(tx, voter)).toEqual([]);
      // Nor does a pilot count as a result to link to from /vote.
      const { rows } = await tx.execute<{ official: number }>(
        sql`SELECT count(*)::int AS official FROM election
             WHERE status = 'RESULTS_DECLARED' AND NOT is_pilot`,
      );
      expect(await anyOfficialResults(tx)).toBe(rows[0]!.official > 0);
    });
  });

  it("shows who was elected and the totals once the 5 days for complaints are over", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const j = await jerusalem(tx);
      await backdate(tx, j.electionId, "results_declared_at", "5 days 1 minute");
      const [result] = await resultsOf(tx, j.voter);
      expect(result!.countsShown).toBe(false);
      expect(result!.positions[0]).toEqual({
        title: "Chairperson",
        outcome: { kind: "elected", name: "Test Candidate A" },
        candidates: null,
        totals: { abstentions: 1, spoilt: 1, ballots: 10 },
      });
      // Nobody who lost is named.
      expect(JSON.stringify(result)).not.toContain("Test Candidate B");
    });
  });

  it("after D51's removal, shows it to the HBC's current members instead", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const leaving = await aMember(tx, "Test Leaving");
      const j = await jerusalem(tx);
      const late = await aMember(tx, "Test Late", { now: true });
      await backdate(tx, j.electionId, "results_declared_at", "8 days");
      // Before the removal, the electorate decides: the late member wasn't in it.
      expect(await resultsOf(tx, late)).toEqual([]);
      expect(await resultsOf(tx, leaving)).toHaveLength(1);

      expect(await removeDueElectionRecords(tx)).toMatchObject({ records: 1, failed: 0 });
      // A transfer to Zion Freretown after the removal.
      await asOwner(tx, async () => {
        await tx.execute(
          sql`UPDATE member_hbc_assignment SET valid_to = now() WHERE member_id = ${leaving.id}`,
        );
        await tx.execute(sql`
          INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
          VALUES (${leaving.id}, (SELECT id FROM hbc WHERE name = 'Zion Freretown'),
                  now() + interval '1 second')`);
      });

      const [kept] = await resultsOf(tx, late);
      expect(kept).toMatchObject({ id: j.electionId, countsShown: false });
      expect(kept!.positions[0]).toEqual({
        title: "Chairperson",
        outcome: { kind: "elected", name: "Test Candidate A" },
        candidates: null,
        totals: { abstentions: 1, spoilt: 1, ballots: 10 },
      });
      expect(await resultsOf(tx, leaving)).toEqual([]);
    });
  });

  it("after D51's removal, a department's confirmed members and the whole parish see theirs", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM department WHERE name = 'KAYO'`,
      );
      const kayo = rows[0]!.id;
      const join = (person: Person, state: "DECLARED" | "CONFIRMED", since = "1 day") =>
        asOwner(tx, () =>
          tx.execute(sql`
            INSERT INTO department_membership
              (member_id, department_id, state, valid_from, confirmed_by_user_id, confirmed_at)
            VALUES (${person.id}, ${kayo}, ${state}, now() - ${since}::interval,
                    ${state === "CONFIRMED" ? "test-committee-57" : null},
                    ${state === "CONFIRMED" ? sql`now()` : sql`NULL`})`),
        );
      const confirmed = await aMember(tx, "Test Confirmed");
      const declaredOnly = await aMember(tx, "Test Declared");
      await join(confirmed, "CONFIRMED");
      await join(declaredOnly, "DECLARED");
      const department = await declared(tx, {
        scope: { type: "DEPARTMENT", departmentId: kayo },
        title: "KAYO 2027",
        backer: confirmed,
      });
      const parish = await declared(tx, {
        scope: { type: "PARISH" },
        title: "Parish 2027",
        backer: confirmed,
      });
      const titles = async (p: Person) => (await resultsOf(tx, p)).map((r) => r.title).sort();
      expect(await titles(confirmed)).toEqual(["KAYO 2027", "Parish 2027"]);
      expect(await titles(declaredOnly)).toEqual(["Parish 2027"]);

      for (const id of [department.electionId, parish.electionId]) {
        await backdate(tx, id, "results_declared_at", "8 days");
      }
      expect(await removeDueElectionRecords(tx)).toMatchObject({ records: 2, failed: 0 });
      const newcomer = await aMember(tx, "Test Newcomer", { now: true });
      await join(newcomer, "CONFIRMED", "0 seconds");
      expect(await titles(confirmed)).toEqual(["KAYO 2027", "Parish 2027"]);
      expect(await titles(declaredOnly)).toEqual(["Parish 2027"]);
      expect(await titles(newcomer)).toEqual(["KAYO 2027", "Parish 2027"]);
    });
  });

  it("shows a tie awaiting its re-run with its votes, then the re-run's winner (D77)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const a = await aMember(tx, "Test Candidate A");
      const b = await aMember(tx, "Test Candidate B");
      const c = await aMember(tx, "Test Candidate C");
      const voter = await aMember(tx, "Test Voter");
      const { electionId, ids } = await declared(tx, {
        scope: { type: "HBC", hbcId: await hbcId(tx, "Jerusalem") },
        title: "Jerusalem HBC",
        candidates: { Chairperson: [a, b, c] },
        votes: { Chairperson: { votes: [4, 4, 1] } },
        backer: voter,
      });
      // Declared long ago, but the 5 days count from the re-run's result, still to come.
      await backdate(tx, electionId, "results_declared_at", "10 days");
      const [waiting] = await resultsOf(tx, voter);
      expect(waiting!.countsShown).toBe(true);
      expect(waiting!.positions[0]).toMatchObject({
        outcome: { kind: "tied", names: ["Test Candidate A", "Test Candidate B"] },
        candidates: [
          { name: "Test Candidate A", votes: 4 },
          { name: "Test Candidate B", votes: 4 },
          { name: "Test Candidate C", votes: 1 },
        ],
      });

      const positionId = ids.Chairperson!.positionId;
      const { electionId: rerunId } = ok(
        await createRerun(tx, OFFICER, { electionId, positionId }),
      );
      await backdate(tx, rerunId, "created_at", "1 day");
      ok(
        await updateElection(tx, OFFICER, {
          electionId: rerunId,
          version: await versionOf(tx, rerunId),
          details: {
            votingOpensAt: new Date(Date.now() - 3_600_000),
            votingClosesAt: new Date(Date.now() + 3_600_000),
          },
        }),
      );
      ok(await advance(tx, rerunId, "NOMINATIONS_CLOSED"));
      ok(await advance(tx, rerunId, "VOTING_OPEN"));
      ok(await advance(tx, rerunId, "VOTING_CLOSED"));
      const rerun = ok(await getElection(tx, OFFICER, rerunId)).election.positions[0]!;
      const byMember = (p: Person) => rerun.candidates.find((x) => x.memberId === p.id)!.id;
      await paper(tx, rerunId, rerun.id, { [byMember(a)]: 2, [byMember(b)]: 5 });
      ok(await advance(tx, rerunId, "TALLIED"));
      ok(await advance(tx, rerunId, "RESULTS_DECLARED"));

      const results = await resultsOf(tx, voter);
      expect(results.map((r) => [r.title, r.isRerun])).toEqual([
        ["Jerusalem HBC: Chairperson re-run", true],
        ["Jerusalem HBC", false],
      ]);
      expect(results[0]!.positions[0]).toMatchObject({
        outcome: { kind: "elected", name: "Test Candidate B" },
        candidates: [
          { name: "Test Candidate B", votes: 5 },
          { name: "Test Candidate A", votes: 2 },
        ],
      });
      // The original's tie is decided, and its counts still shown: the final result is today's.
      expect(results[1]).toMatchObject({ countsShown: true });
      expect(results[1]!.positions[0]!.outcome).toEqual({
        kind: "elected_at_rerun",
        name: "Test Candidate B",
      });

      // Once D45 removes the winner's name from their record, the record of office-holders
      // still names them, in the re-run's entry too (D52, D77).
      await asOwner(tx, () =>
        tx.execute(sql`
          UPDATE member SET status = 'TRANSFERRED_OUT', status_reason = 'Test', full_name = NULL,
                 phone_e164 = NULL, personal_data_redacted_at = now()
           WHERE id = ${b.id}`),
      );
      const redacted = await resultsOf(tx, voter);
      expect(redacted[0]!.positions[0]!.outcome).toEqual({
        kind: "elected",
        name: "Test Candidate B",
      });
      expect(redacted[1]!.positions[0]!.outcome).toEqual({
        kind: "elected_at_rerun",
        name: "Test Candidate B",
      });
    });
  });
});
