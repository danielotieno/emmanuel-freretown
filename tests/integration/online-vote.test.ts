import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../../src/db";
import { GLOBAL, type StaffRole } from "../../src/modules/access";
import {
  ABSTAIN,
  acceptCandidacy,
  advanceElection,
  castOnlineVote,
  checkIn,
  confirmKeyFingerprint,
  createElection,
  createRound,
  findVoterElections,
  getElection,
  listVotingSchedule,
  nominate,
  onlineVotingState,
  setPublicKey,
  updateElection,
  type ElectionActor,
  type VoterSitting,
} from "../../src/modules/elections";
import { decryptBallot } from "../../src/modules/elections/online-ballot";
import type { SmsProvider } from "../../src/modules/notifications";
import {
  requestPhoneChallenge,
  verifyPhoneChallenge,
  type OtpPurpose,
} from "../../src/modules/verification";
import { connectTestDrizzle, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asOwner } from "./staff";

// Online voting at /vote (#34, D27, D57, D71, E1, ADR 0004, database-design.md §7.8) against
// real Postgres, as app_runtime. Every person is synthetic. FWO numbers start 34 and phones
// +25470034, so they can't meet another test file's.

const db = connectTestDrizzle();
const OTP_SECRET = "online-vote-test-otp-secret";

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const OFFICER = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-officer-34");

async function asApp(tx: Transaction) {
  await tx.execute(sql`SET LOCAL ROLE app_runtime`);
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

let counter = 0;

interface Person {
  id: string;
  fwoNumber: string;
  phoneE164: string;
}

/** An ACTIVE member of Jerusalem with a phone (unless `noPhone`), approved since yesterday. */
async function aMember(
  tx: Transaction,
  name: string,
  options: { hbc?: string; noPhone?: boolean } = {},
): Promise<Person> {
  counter++;
  const n = String(counter).padStart(4, "0");
  const fwoNumber = `34${n}`;
  const phoneE164 = `+25470034${n}`;
  // As the owner: app_runtime can't date an approval or a period back (#219).
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ id: string }>(sql`
      WITH m AS (
        INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
        VALUES (${fwoNumber}, ${name}, ${options.noPhone ? null : phoneE164}, 'en',
                now() - interval '1 day')
        RETURNING id)
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
      SELECT m.id, (SELECT id FROM hbc WHERE name = ${options.hbc ?? "Jerusalem"}),
             now() - interval '1 day' FROM m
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
  // D58: an HBC or department election closes nominations only after its list check.
  if (to === "NOMINATIONS_CLOSED") await recordTestListCheck(tx, electionId);
  return advanceElection(tx, OFFICER, {
    electionId,
    version: await versionOf(tx, electionId),
    to: to as never,
  });
}

interface Open {
  electionId: string;
  /** Chairperson, contested by `chair[0]` and `chair[1]`. */
  chairId: string;
  chair: [string, string];
  /** Treasurer, contested by `treasurer[0]` and `treasurer[1]`. */
  treasurerId: string;
  treasurer: [string, string];
  /** Secretary: one candidate, so unopposed and not on the ballot (E3). */
  secretaryId: string;
  secretary: string;
  /** Voters in the electorate who stand for nothing. */
  voters: [Person, Person, Person];
  /** Had no phone at the freeze (E1). */
  noPhone: Person;
  publicKey: Uint8Array;
  privateKey: CryptoKey;
}

/**
 * A Jerusalem HBC election with voting open: Chairperson and Treasurer contested, Secretary
 * unopposed. A pilot unless `official`; with online voting unless `checkInOnly`.
 */
async function votingOpen(
  tx: Transaction,
  options: { official?: boolean; checkInOnly?: boolean } = {},
): Promise<Open> {
  const people: Person[] = [];
  for (let i = 0; i < 10; i++) people.push(await aMember(tx, `Test Voter ${counter + 1}`));
  const noPhone = await aMember(tx, "Test No Phone", { noPhone: true });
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
  const id = (title: string) => positions.find((p) => p.title === title)!.id;
  const stand = async (positionId: string, memberId: string) => {
    const { candidateId } = ok(
      await nominate(tx, OFFICER, {
        positionId,
        memberId,
        source: "PRE",
        nominatedByMemberId: people[8]!.id,
        secondedByMemberId: people[9]!.id,
      }),
    );
    ok(await acceptCandidacy(tx, OFFICER, candidateId));
    return candidateId;
  };
  const chair: [string, string] = [
    await stand(id("Chairperson"), people[0]!.id),
    await stand(id("Chairperson"), people[1]!.id),
  ];
  const treasurer: [string, string] = [
    await stand(id("Treasurer"), people[2]!.id),
    await stand(id("Treasurer"), people[3]!.id),
  ];
  const secretary = await stand(id("Secretary"), people[4]!.id);
  ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  if (!options.checkInOnly) {
    const { fingerprint } = ok(
      await setPublicKey(tx, OFFICER, {
        electionId,
        version: await versionOf(tx, electionId),
        publicKey,
      }),
    );
    ok(await confirmKeyFingerprint(tx, OFFICER, { electionId, fingerprint }));
  }
  ok(await advance(tx, electionId, "VOTING_OPEN"));
  return {
    electionId,
    chairId: id("Chairperson"),
    chair,
    treasurerId: id("Treasurer"),
    treasurer,
    secretaryId: id("Secretary"),
    secretary,
    voters: [people[5]!, people[6]!, people[7]!],
    noPhone,
    publicKey,
    privateKey: pair.privateKey,
  };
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

function vote(
  tx: Transaction,
  open: Open,
  sitting: VoterSitting,
  choices: Record<string, string>,
  pinnedPublicKey: Uint8Array | null = open.publicKey,
) {
  return castOnlineVote(
    tx,
    { sitting, electionId: open.electionId, choices, pinnedPublicKey },
    OTP_SECRET,
  );
}

/** As the owner, which may read the cast box; app_runtime may not (ADR 0004 §2). */
async function castBox(tx: Transaction, electionId: string): Promise<Uint8Array[]> {
  await tx.execute(sql`RESET ROLE`);
  const { rows } = await tx.execute<{ ciphertext: Buffer }>(
    sql`SELECT ciphertext FROM ballot_cast WHERE election_id = ${electionId}`,
  );
  await asApp(tx);
  return rows.map((r) => new Uint8Array(r.ciphertext));
}

async function participation(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ member_id: string; channel: string }>(
    sql`SELECT member_id, channel FROM voter_participation WHERE election_id = ${electionId}`,
  );
  return rows;
}

describe("the voter's elections (D57, E1, E3, rule 3)", () => {
  it("lists each open election with its contested positions, until the member has voted", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const [voter] = open.voters;
      const sitting = await sittingOf(tx, voter);

      const found = ok(await findVoterElections(tx, sitting, OTP_SECRET));
      expect(found.voterName).toMatch(/^Test Voter/);
      expect(found.elections).toHaveLength(1);
      const listed = found.elections[0]!;
      expect(listed).toMatchObject({ id: open.electionId, isPilot: true, voted: false });
      // Secretary is unopposed (E3), so only Chairperson and Treasurer are on the ballot.
      expect(listed.positions.map((p) => p.title)).toEqual(["Chairperson", "Treasurer"]);
      expect(listed.positions[0]!.candidates.map((c) => c.id).sort()).toEqual(
        [...open.chair].sort(),
      );
      // No counts or results while voting is open (D57).
      expect(JSON.stringify(found)).not.toMatch(/votes|turnout|count/i);

      ok(
        await vote(tx, open, sitting, {
          [open.chairId]: open.chair[0],
          [open.treasurerId]: ABSTAIN,
        }),
      );
      const after = ok(await findVoterElections(tx, sitting, OTP_SECRET));
      expect(after.elections[0]).toMatchObject({ voted: true, positions: [] });
    });
  });

  it("answers every non-match the same way, and refuses a sitting that isn't valid", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const [voter, other] = open.voters;
      const outsider = await aMember(tx, "Test Outsider", { hbc: "Zion Freretown" });
      const empty = { ok: true, voterName: null, elections: [] };

      const sitting = await sittingOf(tx, voter);
      // Another member's FWO number with this phone: no match.
      expect(
        await findVoterElections(tx, { ...sitting, fwoNumber: other.fwoNumber }, OTP_SECRET),
      ).toEqual(empty);
      // Not in this election's electorate: the same answer.
      expect(await findVoterElections(tx, await sittingOf(tx, outsider), OTP_SECRET)).toEqual(
        empty,
      );
      // Leading zeros don't count (D61).
      expect(
        ok(
          await findVoterElections(
            tx,
            { ...sitting, fwoNumber: `00${voter.fwoNumber}` },
            OTP_SECRET,
          ),
        ).elections,
      ).toHaveLength(1);

      // The token is for this phone, and for VOTE only.
      expect(
        await findVoterElections(tx, { ...sitting, phone: other.phoneE164 }, OTP_SECRET),
      ).toEqual({ ok: false, reason: "sitting" });
      const statusToken = await tokenFor(tx, voter.phoneE164, "STATUS_CHECK");
      expect(await findVoterElections(tx, { ...sitting, token: statusToken }, OTP_SECRET)).toEqual({
        ok: false,
        reason: "sitting",
      });
      expect(await findVoterElections(tx, { ...sitting, token: "" }, OTP_SECRET)).toEqual({
        ok: false,
        reason: "sitting",
      });

      // A sitting lasts 15 minutes from the code (D57): then a new code.
      await tx.execute(sql`UPDATE phone_challenge SET verified_at = now() - interval '16 minutes'
                            WHERE purpose = 'VOTE' AND phone_e164 = ${voter.phoneE164}`);
      expect(await findVoterElections(tx, sitting, OTP_SECRET)).toEqual({
        ok: false,
        reason: "sitting",
      });
    });
  });

  it("leaves out an election without online voting, and a member with no phone at the freeze", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const checkInOnly = await votingOpen(tx, { checkInOnly: true });
      expect(
        await findVoterElections(tx, await sittingOf(tx, checkInOnly.voters[0]), OTP_SECRET),
      ).toEqual({ ok: true, voterName: null, elections: [] });

      const open = await votingOpen(tx);
      // E1: no phone when the electorate was frozen, a phone now: still votes in person. During
      // the election the change needs a second staff user's approval (D58, #139).
      await tx.execute(
        sql`INSERT INTO phone_change_request (member_id, phone_e164, reason, requested_by_user_id)
            VALUES (${open.noPhone.id}, ${open.noPhone.phoneE164}, 'Synthetic reason', 'test-a')`,
      );
      await tx.execute(
        sql`UPDATE phone_change_request SET status = 'APPROVED', decided_by_user_id = 'test-b'
             WHERE member_id = ${open.noPhone.id} AND status = 'PENDING'`,
      );
      await tx.execute(
        sql`UPDATE member SET phone_e164 = ${open.noPhone.phoneE164} WHERE id = ${open.noPhone.id}`,
      );
      const sitting = await sittingOf(tx, open.noPhone);
      expect(await findVoterElections(tx, sitting, OTP_SECRET)).toEqual({
        ok: true,
        voterName: null,
        elections: [],
      });
      expect(
        await vote(tx, open, sitting, { [open.chairId]: ABSTAIN, [open.treasurerId]: ABSTAIN }),
      ).toEqual({ ok: false, reason: "in_person" });
    });
  });
});

describe("an online vote (invariants 1 and 2, ADR 0004 §1–§2)", () => {
  it("records the participation, a ballot that opens to the choices, and an audit entry without them", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const [voter] = open.voters;
      const sitting = await sittingOf(tx, voter);

      expect(
        await vote(tx, open, sitting, {
          [open.chairId]: open.chair[1],
          [open.treasurerId]: ABSTAIN,
        }),
      ).toEqual({ ok: true });

      expect(await participation(tx, open.electionId)).toEqual([
        { member_id: voter.id, channel: "ONLINE" },
      ]);
      const ballots = await castBox(tx, open.electionId);
      expect(ballots).toHaveLength(1);
      expect(ballots[0]!.length).toBe(593);
      expect(
        await decryptBallot(
          { privateKey: open.privateKey, publicKey: open.publicKey },
          open.electionId,
          ballots[0]!,
        ),
      ).toEqual([
        { positionId: open.chairId, candidateId: open.chair[1] },
        { positionId: open.treasurerId, candidateId: null },
      ]);

      const { rows } = await tx.execute<{ action: string; actor_type: string; after: unknown }>(
        sql`SELECT action, actor_type, after FROM audit_entry
             WHERE entity_id = ${open.electionId} ORDER BY id DESC LIMIT 1`,
      );
      expect(rows[0]).toEqual({
        action: "election.vote",
        actor_type: "PUBLIC",
        after: { memberId: voter.id, channel: "ONLINE" },
      });
    });
  });

  it("is final: a second vote, and a vote after a check-in, are refused", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx, { official: true });
      const [voter, checkedIn] = open.voters;
      const choices = { [open.chairId]: open.chair[0], [open.treasurerId]: open.treasurer[0] };
      const sitting = await sittingOf(tx, voter);

      ok(await vote(tx, open, sitting, choices));
      expect(await vote(tx, open, sitting, choices)).toEqual({
        ok: false,
        reason: "already_voted",
      });

      ok(await checkIn(tx, OFFICER, { electionId: open.electionId, memberId: checkedIn.id }));
      expect(await vote(tx, open, await sittingOf(tx, checkedIn), choices)).toEqual({
        ok: false,
        reason: "already_voted",
      });
      expect(await castBox(tx, open.electionId)).toHaveLength(1);
    });
  });

  it("refuses choices that aren't exactly the ballot's", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const sitting = await sittingOf(tx, open.voters[0]);
      const refused = { ok: false, reason: "invalid_choices" };

      // A position left out.
      expect(await vote(tx, open, sitting, { [open.chairId]: open.chair[0] })).toEqual(refused);
      // A candidate of another position.
      expect(
        await vote(tx, open, sitting, {
          [open.chairId]: open.treasurer[0],
          [open.treasurerId]: ABSTAIN,
        }),
      ).toEqual(refused);
      // The unopposed position as well (E3).
      expect(
        await vote(tx, open, sitting, {
          [open.chairId]: ABSTAIN,
          [open.treasurerId]: ABSTAIN,
          [open.secretaryId]: open.secretary,
        }),
      ).toEqual(refused);
      // Not a candidate at all.
      expect(
        await vote(tx, open, sitting, { [open.chairId]: "nobody", [open.treasurerId]: ABSTAIN }),
      ).toEqual(refused);
      expect(await participation(tx, open.electionId)).toEqual([]);
      expect(await castBox(tx, open.electionId)).toEqual([]);
    });
  });

  it("writes nothing when the key isn't the one pinned in the Worker (ADR 0004 §1)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const sitting = await sittingOf(tx, open.voters[0]);
      const choices = { [open.chairId]: ABSTAIN, [open.treasurerId]: ABSTAIN };
      const other = new Uint8Array(open.publicKey);
      other[64]! ^= 1;

      expect(await vote(tx, open, sitting, choices, null)).toEqual({
        ok: false,
        reason: "key_mismatch",
      });
      expect(await vote(tx, open, sitting, choices, other)).toEqual({
        ok: false,
        reason: "key_mismatch",
      });
      expect(await participation(tx, open.electionId)).toEqual([]);
      expect(await castBox(tx, open.electionId)).toEqual([]);
    });
  });

  it("refuses a member who can no longer vote, and an election that has closed", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const [deceased, inactive, late] = open.voters;
      const choices = { [open.chairId]: ABSTAIN, [open.treasurerId]: ABSTAIN };

      // D71: in the electorate, but DECEASED since the freeze. Their phone no longer finds them.
      const sitting = await sittingOf(tx, deceased);
      await tx.execute(
        sql`UPDATE member SET status = 'DECEASED', status_reason = 'Test', phone_e164 = NULL
             WHERE id = ${deceased.id}`,
      );
      expect(await vote(tx, open, sitting, choices)).toEqual({ ok: false, reason: "not_found" });

      // D71: an INACTIVE member in the electorate votes.
      await tx.execute(
        sql`UPDATE member SET status = 'INACTIVE', status_reason = 'Test' WHERE id = ${inactive.id}`,
      );
      ok(await vote(tx, open, await sittingOf(tx, inactive), choices));

      const lateSitting = await sittingOf(tx, late);
      ok(await advance(tx, open.electionId, "VOTING_CLOSED"));
      expect(await vote(tx, open, lateSitting, choices)).toEqual({ ok: false, reason: "closed" });
      expect(ok(await findVoterElections(tx, lateSitting, OTP_SECRET)).elections).toEqual([]);
    });
  });

  it("the database refuses an online participation for a member with no phone at the freeze (EL009)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const code = await tx
        .transaction(async (inner) => {
          await inner.execute(sql`
            INSERT INTO voter_participation (election_id, member_id, channel)
            VALUES (${open.electionId}, ${open.noPhone.id}, 'ONLINE')`);
        })
        .then(
          () => null,
          (error: { code?: string; cause?: { code?: string } }) => error.code ?? error.cause?.code,
        );
      expect(code).toBe("EL009");
      // In person, the same member is checked in as before (E1).
      ok(await checkIn(tx, OFFICER, { electionId: open.electionId, memberId: open.noPhone.id }));
    });
  });
});

describe("the public schedule (routes: schedule when closed)", () => {
  it("lists elections with a window not yet over, by title and time only", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const open = await votingOpen(tx);
      const checkInOnly = await votingOpen(tx, { checkInOnly: true });
      const closed = await votingOpen(tx);
      ok(await advance(tx, closed.electionId, "VOTING_CLOSED"));

      const schedule = await listVotingSchedule(tx);
      // Only these tests' rows are compared: other elections may exist in the database.
      const { rows } = await tx.execute<{ id: string; title: string }>(
        sql`SELECT id, title FROM election WHERE id IN (${open.electionId}, ${checkInOnly.electionId}, ${closed.electionId})`,
      );
      expect(rows).toHaveLength(3);
      const mine = schedule.filter((e) => e.title === "Jerusalem HBC");
      expect(mine.map((e) => ({ online: e.onlineVoting, openNow: e.openNow })).sort()).toEqual(
        expect.arrayContaining([
          { online: true, openNow: true },
          { online: false, openNow: false },
        ]),
      );
      // The closed one is gone; no candidate, count or member is in it.
      expect(mine).toHaveLength(2);
      expect(Object.keys(mine[0]!).sort()).toEqual(
        ["isPilot", "onlineVoting", "openNow", "title", "votingClosesAt", "votingOpensAt"].sort(),
      );
    });
  });

  it("tells the homepage whether online voting is open, coming or neither (#226)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      // Integration tests run one file at a time and roll back, so no other election is here.
      expect(await onlineVotingState(tx)).toBe("none");

      // A paper-only election, even open, doesn't invite members to vote online.
      await votingOpen(tx, { checkInOnly: true });
      expect(await onlineVotingState(tx)).toBe("none");

      // An online election on the schedule, with nominations open: coming.
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM hbc WHERE name = 'Jerusalem'`,
      );
      const { electionId } = ok(
        await createElection(tx, OFFICER, {
          roundId: null,
          title: "Jerusalem HBC",
          scope: { type: "HBC", hbcId: rows[0]!.id },
        }),
      );
      ok(
        await updateElection(tx, OFFICER, {
          electionId,
          version: 0,
          details: {
            onlineVoting: true,
            votingOpensAt: new Date(Date.now() + 86_400_000),
            votingClosesAt: new Date(Date.now() + 90_000_000),
          },
        }),
      );
      expect(await onlineVotingState(tx)).toBe("none"); // still a draft
      ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
      expect(await onlineVotingState(tx)).toBe("coming");

      // One open for online votes: open, whatever else is coming.
      const open = await votingOpen(tx);
      expect(await onlineVotingState(tx)).toBe("open");

      // Once it closes, the coming one is what's left.
      ok(await advance(tx, open.electionId, "VOTING_CLOSED"));
      expect(await onlineVotingState(tx)).toBe("coming");
    });
  });
});
