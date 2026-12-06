import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { safeQuery, SafeDatabaseError, type DbOrTx, type Transaction } from "../../db";
import {
  candidate,
  election,
  electorateEntry,
  member,
  position,
  voterParticipation,
} from "../../db/schema";
import * as audit from "../audit";
import { readFwoNumber } from "../membership";
import { checkVoteSitting, normalizeKenyanPhone } from "../verification";
import { UUID } from "./admin";
import { encryptBallot, MAX_BALLOT_POSITIONS, type BallotChoice } from "./online-ballot";
import { contestedPositions } from "./rules";

/**
 * Online voting at /vote (#34, D27, D57, ADR 0004, database-design.md §7.8). A member proves
 * control of their phone with one code per sitting, then sees every open election they may vote
 * in online and votes in each on its own. The vote is the participation, the encrypted ballot in
 * the cast box and the audit entry, in one transaction (invariant 1). The database refuses a
 * second vote, a vote after a check-in, a vote after close, a member who can no longer vote
 * (D71) and one who votes in person (E1), whatever this code does.
 *
 * Nothing here returns, logs or audits a choice, a ciphertext or the cast box's row (ADR 0004
 * §1, §2): a vote's result is only whether it was recorded.
 */

/** Who is voting: what the member typed, and the token their one code bought (D57). */
export interface VoterSitting {
  fwoNumber: string;
  phone: string;
  token: string;
}

export interface BallotCandidate {
  id: string;
  name: string;
}

export interface BallotPosition {
  id: string;
  title: string;
  /** The accepted candidates, by name. */
  candidates: BallotCandidate[];
}

export interface VoterElection {
  id: string;
  title: string;
  isPilot: boolean;
  votingClosesAt: Date;
  /** The member has voted in it, online or in person (D57). */
  voted: boolean;
  /** The contested positions, in the election's order (E3); empty once voted. */
  positions: BallotPosition[];
}

export type VoterElectionsResult =
  | {
      ok: true;
      /** Null, with no elections, for every non-match (rule 3). */
      voterName: string | null;
      elections: VoterElection[];
    }
  /** The sitting is over or was never valid: the member asks for a new code. */
  | { ok: false; reason: "sitting" };

type Voter = { memberId: string; fullName: string };

/**
 * The member whose FWO number and phone are both those typed, whose record is ACTIVE or
 * INACTIVE (D71); null otherwise. Only after the sitting is checked. Also read by `findVoterResults`.
 */
export async function findVoter(tx: DbOrTx, sitting: VoterSitting): Promise<Voter | null> {
  const fwoNumber = readFwoNumber(sitting.fwoNumber);
  const phoneE164 = normalizeKenyanPhone(sitting.phone);
  if (!fwoNumber || !phoneE164) return null;
  const [row] = await safeQuery(() =>
    tx
      .select({ memberId: member.id, fullName: member.fullName })
      .from(member)
      .where(
        and(
          eq(member.fwoNumber, fwoNumber),
          eq(member.phoneE164, phoneE164),
          inArray(member.status, ["ACTIVE", "INACTIVE"]),
        ),
      )
      .limit(1),
  );
  return row?.fullName ? { memberId: row.memberId, fullName: row.fullName } : null;
}

export async function sittingValid(tx: DbOrTx, sitting: VoterSitting, otpSecret: string) {
  const phoneE164 = normalizeKenyanPhone(sitting.phone);
  if (!phoneE164) return false;
  return checkVoteSitting(tx, { token: sitting.token, phoneE164 }, otpSecret);
}

/** Open for online votes now: VOTING_OPEN, online voting on, inside the window. */
const openNow = and(
  eq(election.status, "VOTING_OPEN"),
  eq(election.onlineVoting, true),
  sql`${election.votingOpensAt} <= now()`,
  sql`${election.votingClosesAt} > now()`,
);

/** Each election's contested positions with their accepted candidates, by name (E3). */
async function ballotsFor(
  tx: DbOrTx,
  electionIds: string[],
): Promise<Map<string, BallotPosition[]>> {
  const ballots = new Map<string, BallotPosition[]>();
  if (electionIds.length === 0) return ballots;
  const rows = await safeQuery(() =>
    tx
      .select({
        electionId: position.electionId,
        positionId: position.id,
        title: position.title,
        candidateId: candidate.id,
        name: member.fullName,
      })
      .from(position)
      .innerJoin(
        candidate,
        and(eq(candidate.positionId, position.id), eq(candidate.status, "ACCEPTED")),
      )
      .innerJoin(member, eq(member.id, candidate.memberId))
      .where(inArray(position.electionId, electionIds))
      .orderBy(asc(position.sortOrder), asc(member.fullName), asc(candidate.id)),
  );
  for (const row of rows) {
    const positions = ballots.get(row.electionId) ?? [];
    let entry = positions.find((p) => p.id === row.positionId);
    if (!entry) {
      entry = { id: row.positionId, title: row.title, candidates: [] };
      positions.push(entry);
    }
    entry.candidates.push({ id: row.candidateId, name: row.name ?? "" });
    ballots.set(row.electionId, positions);
  }
  for (const [id, positions] of ballots) {
    ballots.set(
      id,
      contestedPositions(
        positions.map((p) => ({ ...p, acceptedCandidates: p.candidates.length })),
      ).map(({ acceptedCandidates: _, ...p }) => p),
    );
  }
  return ballots;
}

/**
 * The open elections the sitting's member may vote in online (D57): in VOTING_OPEN with online
 * voting on and inside their window, with the member in the electorate with a personal phone at
 * the freeze (E1), and at least one contested position (E3). Each is marked voted or not,
 * whichever channel, and carries its ballot until voted. No counts or results (D57).
 *
 * A sitting that isn't valid is refused; every other non-match, including a member with nothing
 * open to them, is the same empty answer (rule 3).
 */
export async function findVoterElections(
  db: DbOrTx,
  sitting: VoterSitting,
  otpSecret: string,
): Promise<VoterElectionsResult> {
  return db.transaction(async (tx): Promise<VoterElectionsResult> => {
    if (!(await sittingValid(tx, sitting, otpSecret))) return { ok: false, reason: "sitting" };
    const voter = await findVoter(tx, sitting);
    if (!voter) return { ok: true, voterName: null, elections: [] };

    const rows = await safeQuery(() =>
      tx
        .select({
          id: election.id,
          title: election.title,
          isPilot: election.isPilot,
          votingClosesAt: election.votingClosesAt,
          voted: sql<boolean>`${voterParticipation.memberId} IS NOT NULL`,
        })
        .from(election)
        .innerJoin(
          electorateEntry,
          and(
            eq(electorateEntry.electionId, election.id),
            eq(electorateEntry.memberId, voter.memberId),
            eq(electorateEntry.remoteAllowed, true),
          ),
        )
        .leftJoin(
          voterParticipation,
          and(
            eq(voterParticipation.electionId, election.id),
            eq(voterParticipation.memberId, voter.memberId),
          ),
        )
        .where(openNow)
        .orderBy(asc(election.votingClosesAt), asc(election.title)),
    );
    const ballots = await ballotsFor(
      tx,
      rows.filter((r) => !r.voted).map((r) => r.id),
    );
    const elections = rows
      .map((row) => ({
        id: row.id,
        title: row.title,
        isPilot: row.isPilot,
        votingClosesAt: row.votingClosesAt!,
        voted: row.voted,
        positions: row.voted ? [] : (ballots.get(row.id) ?? []),
      }))
      // An election with nothing contested has nothing to vote on (E3).
      .filter((e) => e.voted || e.positions.length > 0);
    if (elections.length === 0) return { ok: true, voterName: null, elections: [] };
    return { ok: true, voterName: voter.fullName, elections };
  });
}

export type OnlineVoteRefusal =
  /** The sitting is over or was never valid: ask for a new code. */
  | "sitting"
  /** No such election open to this member online (rule 3: one answer for every non-match). */
  | "not_found"
  /** Voting has closed, or the election is no longer open for online votes. */
  | "closed"
  /** The member has voted in this election, online or in person (invariant 2). */
  | "already_voted"
  /** The member had no personal phone at the freeze, so votes in person (E1, EL009). */
  | "in_person"
  /** The member's record is no longer ACTIVE or INACTIVE (D71, EL008). */
  | "cannot_vote"
  /** The choices don't answer exactly the ballot's positions with its candidates. */
  | "invalid_choices"
  /**
   * The election's key in the database isn't the one pinned in the Worker (ADR 0004 §1).
   * Nothing is written; an operator must look at it.
   */
  | "key_mismatch";

export type OnlineVoteResult = { ok: true } | { ok: false; reason: OnlineVoteRefusal };

/** A position's choice as posted: a candidate's id, or ABSTAIN. */
export const ABSTAIN = "ABSTAIN";

class VoteRefused extends Error {
  constructor(readonly reason: OnlineVoteRefusal) {
    super(reason);
  }
}

function voteRefusalFor(error: unknown): OnlineVoteRefusal | null {
  if (!(error instanceof SafeDatabaseError)) return null;
  switch (error.sqlState) {
    case "23505": // voter_participation's primary key: voted, or checked in (invariant 2)
      return "already_voted";
    case "23503": // the participation's foreign key: not in the electorate
      return "not_found";
    case "EL001":
    case "EL005":
      return "closed";
    case "EL008":
      return "cannot_vote";
    case "EL009":
      return "in_person";
    default:
      return null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Records one online vote (D27, D57, ADR 0004 §1–§2). Checks, in one transaction: the sitting;
 * the member (FWO number and phone, ACTIVE or INACTIVE); that the election is open to them
 * online; that the choices answer every contested position with one of its accepted candidates
 * or an abstention, and nothing else; and that the election's key is the one pinned in the
 * Worker. Then it encrypts the ballot, inserts the participation (so a second vote or a vote
 * after a check-in is refused), puts the ballot in the cast box with `cast_ballot`, and writes
 * `election.vote` with the member and channel only. A refusal at any step undoes all of it.
 *
 * `pinnedPublicKey` is `ELECTION_PUBLIC_KEYS`' key for this election, or null if it has none.
 */
export async function castOnlineVote(
  db: DbOrTx,
  input: {
    sitting: VoterSitting;
    electionId: string;
    /** Position id → candidate id, or ABSTAIN. */
    choices: Readonly<Record<string, string>>;
    pinnedPublicKey: Uint8Array | null;
    requestId?: string;
  },
  otpSecret: string,
): Promise<OnlineVoteResult> {
  const { sitting, electionId, choices } = input;
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  try {
    await db.transaction(async (tx) => {
      if (!(await sittingValid(tx, sitting, otpSecret))) throw new VoteRefused("sitting");
      const voter = await findVoter(tx, sitting);
      if (!voter) throw new VoteRefused("not_found");
      const { publicKey } = await openElectionFor(tx, electionId, voter.memberId);
      const ballot = await checkChoices(tx, electionId, choices);

      if (!input.pinnedPublicKey || !sameBytes(input.pinnedPublicKey, publicKey)) {
        throw new VoteRefused("key_mismatch");
      }
      const ciphertext = await encryptBallot(publicKey, electionId, ballot);

      // The participation first: its primary key refuses a second vote (ADR 0004 §2).
      await safeQuery(() =>
        tx.insert(voterParticipation).values({
          electionId,
          memberId: voter.memberId,
          channel: "ONLINE",
        }),
      );
      await safeQuery(() =>
        tx.execute(
          sql`SELECT public.cast_ballot(${electionId}::uuid, ${Buffer.from(ciphertext)}::bytea)`,
        ),
      );
      await audit.write(tx, {
        actor: { type: "PUBLIC" },
        action: "election.vote",
        entityType: "election",
        entityId: electionId,
        after: { memberId: voter.memberId, channel: "ONLINE" },
        requestId: input.requestId,
      });
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof VoteRefused) return { ok: false, reason: error.reason };
    const reason = voteRefusalFor(error);
    if (reason) return { ok: false, reason };
    throw error;
  }
}

/**
 * The election, open now for online votes, with this member in its electorate: its key. The
 * plain reasons first, so the member sees them before the database's own refusals would.
 */
async function openElectionFor(
  tx: Transaction,
  electionId: string,
  memberId: string,
): Promise<{ publicKey: Uint8Array }> {
  const [row] = await safeQuery(() =>
    tx
      .select({
        publicKey: election.publicKey,
        open: sql<boolean>`coalesce(${openNow}, false)`,
        remoteAllowed: electorateEntry.remoteAllowed,
        voted: sql<boolean>`${voterParticipation.memberId} IS NOT NULL`,
      })
      .from(election)
      .innerJoin(
        electorateEntry,
        and(eq(electorateEntry.electionId, election.id), eq(electorateEntry.memberId, memberId)),
      )
      .leftJoin(
        voterParticipation,
        and(
          eq(voterParticipation.electionId, election.id),
          eq(voterParticipation.memberId, memberId),
        ),
      )
      .where(eq(election.id, electionId)),
  );
  if (!row) throw new VoteRefused("not_found");
  if (!row.remoteAllowed) throw new VoteRefused("in_person");
  if (row.voted) throw new VoteRefused("already_voted");
  if (!row.open || !row.publicKey) throw new VoteRefused("closed");
  return { publicKey: row.publicKey };
}

/** The choices as a ballot, in the election's order: exactly its contested positions (E3). */
async function checkChoices(
  tx: Transaction,
  electionId: string,
  choices: Readonly<Record<string, string>>,
): Promise<BallotChoice[]> {
  const positions = (await ballotsFor(tx, [electionId])).get(electionId) ?? [];
  if (positions.length === 0 || positions.length > MAX_BALLOT_POSITIONS) {
    throw new VoteRefused("not_found");
  }
  const keys = Object.keys(choices);
  if (keys.length !== positions.length) throw new VoteRefused("invalid_choices");
  return positions.map((p) => {
    const choice = Object.hasOwn(choices, p.id) ? choices[p.id] : undefined;
    if (choice === ABSTAIN) return { positionId: p.id, candidateId: null };
    if (!choice || !p.candidates.some((c) => c.id === choice)) {
      throw new VoteRefused("invalid_choices");
    }
    return { positionId: p.id, candidateId: choice };
  });
}

export interface ScheduledElection {
  title: string;
  isPilot: boolean;
  onlineVoting: boolean;
  votingOpensAt: Date;
  votingClosesAt: Date;
  /** Open for online votes now. */
  openNow: boolean;
}

/**
 * The public schedule on /vote (routes: "schedule when closed, ballot when open"): every
 * election whose voting window is set and not yet over, from nominations opening to voting
 * closing, with whether it is online or in person only (D37's fallback). Titles and times only:
 * no candidates, counts or results, which are never on an open page (D57).
 */
export async function listVotingSchedule(db: DbOrTx): Promise<ScheduledElection[]> {
  const rows = await safeQuery(() =>
    db
      .select({
        title: election.title,
        isPilot: election.isPilot,
        onlineVoting: election.onlineVoting,
        votingOpensAt: election.votingOpensAt,
        votingClosesAt: election.votingClosesAt,
        openNow: sql<boolean>`coalesce(${openNow}, false)`,
      })
      .from(election)
      .where(
        and(
          inArray(election.status, ["NOMINATIONS_OPEN", "NOMINATIONS_CLOSED", "VOTING_OPEN"]),
          sql`${election.votingOpensAt} IS NOT NULL`,
          sql`${election.votingClosesAt} > now()`,
        ),
      )
      .orderBy(asc(election.votingOpensAt), asc(election.title))
      .limit(30),
  );
  return rows.map((r) => ({
    ...r,
    votingOpensAt: r.votingOpensAt!,
    votingClosesAt: r.votingClosesAt!,
  }));
}

/** Whether online voting is open now, coming (on the public schedule, not yet open) or neither. */
export type OnlineVotingState = "open" | "coming" | "none";

/**
 * Online voting's state for the homepage's way in to /vote (#226): "open" while any election is
 * open for online votes, "coming" while one that will take online votes is on the public
 * schedule (from nominations opening, as on /vote) but not open, else "none". Paper-only
 * elections don't count: the homepage invites members to vote online. A state only: no titles,
 * times or counts, so it is safe to cache for every visitor.
 */
export async function onlineVotingState(db: DbOrTx): Promise<OnlineVotingState> {
  const [row] = await safeQuery(() =>
    db
      .select({
        scheduled: sql<number>`count(*)::int`,
        open: sql<boolean>`coalesce(bool_or(coalesce(${openNow}, false)), false)`,
      })
      .from(election)
      .where(
        and(
          eq(election.onlineVoting, true),
          inArray(election.status, ["NOMINATIONS_OPEN", "NOMINATIONS_CLOSED", "VOTING_OPEN"]),
          sql`${election.votingOpensAt} IS NOT NULL`,
          sql`${election.votingClosesAt} > now()`,
        ),
      ),
  );
  if (row?.open) return "open";
  return row && row.scheduled > 0 ? "coming" : "none";
}
