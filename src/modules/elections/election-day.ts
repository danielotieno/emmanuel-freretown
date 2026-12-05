import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import {
  election,
  electionTurnout,
  electorateEntry,
  member,
  pilotPaperCheckin,
  voterParticipation,
} from "../../db/schema";
import * as audit from "../audit";
import { readFwoNumber } from "../membership";
import { Refused, run, staff, UUID, type ElectionActor, type ElectionResult } from "./admin";
import { mayDo, type ElectionStatus } from "./rules";
import {
  isConfirmed,
  isContested,
  readTallies,
  totalsOf,
  type PositionTallies,
  type TallyKind,
} from "./tallies";
import { confirmTally, enterTally } from "./tally-entry";

/**
 * Election day (#35, database-design.md §7.7): an Election Committee Member checks members in
 * for a paper ballot, and after voting closes one enters the paper totals and another confirms
 * them (D72). Each function checks who may do it (rule 1) and writes its audit entry in the same
 * transaction (rule 4). The database refuses a second participation, a vote outside
 * VOTING_OPEN, a member who can no longer vote (D71) and a change to confirmed totals, whatever
 * the caller does.
 */

const VOTER_SEARCH_LIMIT = 20;

export interface ElectionDaySummary {
  id: string;
  title: string;
  status: ElectionStatus;
  isPilot: boolean;
  onlineVoting: boolean;
  ballotsShuffled: boolean;
  resultsDeclaredAt: Date | null;
  keyDestroyedAt: Date | null;
  /** Who voted, the counts per candidate and the ballots are removed (D51, D52, §7.10). */
  recordsRemovedAt: Date | null;
}

/** Counts only, for the committee (D57): never who. */
export interface Turnout {
  eligible: number;
  votedOnline: number;
  checkedIn: number;
  /** A pilot only: voted online, then took a paper ballot (D38). */
  paperAfterOnline: number;
}

const summaryColumns = {
  id: election.id,
  title: election.title,
  status: election.status,
  isPilot: election.isPilot,
  onlineVoting: election.onlineVoting,
  ballotsShuffled: sql<boolean>`${election.ballotsShuffledAt} IS NOT NULL`,
  resultsDeclaredAt: election.resultsDeclaredAt,
  keyDestroyedAt: election.keyDestroyedAt,
  recordsRemovedAt: election.recordsRemovedAt,
};

/**
 * The elections with voting open (check-in), closed (paper totals, and online totals at an
 * official election), tallied, or declared (a pilot's online totals and comparison, the key's
 * destruction): newest first.
 */
export async function listElectionDay(
  db: DbOrTx,
  actor: ElectionActor,
): Promise<ElectionResult<{ elections: ElectionDaySummary[] }>> {
  if (!mayDo(actor.grants, "electionDay")) return { ok: false, reason: "forbidden" };
  const elections = await safeQuery(() =>
    db
      .select(summaryColumns)
      .from(election)
      .where(
        inArray(election.status, ["VOTING_OPEN", "VOTING_CLOSED", "TALLIED", "RESULTS_DECLARED"]),
      )
      .orderBy(desc(election.createdAt), asc(election.title)),
  );
  return { ok: true, elections };
}

/**
 * The turnout: once the results are declared, as recorded then (D53), which outlives the
 * participation records (D51); before, counted from them as voting goes on.
 */
async function turnoutOf(db: DbOrTx, electionId: string): Promise<Turnout> {
  const [recorded] = await safeQuery(() =>
    db.select().from(electionTurnout).where(eq(electionTurnout.electionId, electionId)),
  );
  if (recorded) {
    return {
      eligible: recorded.eligible,
      votedOnline: recorded.votedOnline,
      checkedIn: recorded.votedManual,
      paperAfterOnline: recorded.votedBoth ?? 0,
    };
  }
  const { rows } = await safeQuery(() =>
    db.execute<{ eligible: number; online: number; manual: number; both: number }>(sql`
      SELECT (SELECT count(*)::int FROM electorate_entry WHERE election_id = ${electionId}::uuid) AS eligible,
             (SELECT count(*)::int FROM voter_participation
               WHERE election_id = ${electionId}::uuid AND channel = 'ONLINE') AS online,
             (SELECT count(*)::int FROM voter_participation
               WHERE election_id = ${electionId}::uuid AND channel = 'MANUAL') AS manual,
             (SELECT count(*)::int FROM pilot_paper_checkin
               WHERE election_id = ${electionId}::uuid) AS both`),
  );
  const row = rows[0]!;
  return {
    eligible: row.eligible,
    votedOnline: row.online,
    checkedIn: row.manual,
    paperAfterOnline: row.both,
  };
}

/** One election on its day, with its turnout so far. */
export async function getElectionDay(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ election: ElectionDaySummary; turnout: Turnout }>> {
  if (!mayDo(actor.grants, "electionDay")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  const [row] = await safeQuery(() =>
    db.select(summaryColumns).from(election).where(eq(election.id, electionId)),
  );
  if (!row) return { ok: false, reason: "not_found" };
  return { ok: true, election: row, turnout: await turnoutOf(db, electionId) };
}

// ---------------------------------------------------------------- check-in

export interface Voter {
  memberId: string;
  fullName: string | null;
  fwoNumber: string;
  state: "not_voted" | "voted_online" | "checked_in" | "voted_online_and_paper";
  /** False once the record is no longer ACTIVE or INACTIVE (D71): no ballot. */
  canVote: boolean;
}

/**
 * Finds members in the election's electorate, by FWO number (leading zeros don't count, D61)
 * or part of the name, while voting is open. Someone not in the electorate is never found
 * (D72). Never by phone, and no phone is returned. Records `member.search` with the number of
 * results, never the terms (D31); the terms must never reach a URL or a log (rule 2).
 */
export async function findVoters(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; query: string },
): Promise<ElectionResult<{ voters: Voter[]; total: number }>> {
  if (!mayDo(actor.grants, "electionDay")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(input.electionId)) return { ok: false, reason: "not_found" };
  const query = input.query.trim().replace(/\s+/g, " ");
  const digitsOnly = /^[0-9]+$/.test(query);
  const length = [...query].length;
  if (length < (digitsOnly ? 1 : 2) || length > 120) return { ok: false, reason: "invalid" };

  const [row] = await safeQuery(() =>
    db.select({ status: election.status }).from(election).where(eq(election.id, input.electionId)),
  );
  if (!row) return { ok: false, reason: "not_found" };
  if (row.status !== "VOTING_OPEN") return { ok: false, reason: "wrong_status" };

  const matches: SQL[] = [];
  const fwoNumber = readFwoNumber(query);
  if (fwoNumber !== null) matches.push(eq(member.fwoNumber, fwoNumber));
  if (/\p{L}/u.test(query)) {
    const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`);
    matches.push(ilike(member.fullName, `%${escaped}%`));
  }
  const where = and(
    eq(electorateEntry.electionId, input.electionId),
    matches.length ? or(...matches) : sql`false`,
  );
  const [rows, [totals]] = await Promise.all([
    safeQuery(() =>
      db
        .select({
          memberId: member.id,
          fullName: member.fullName,
          fwoNumber: member.fwoNumber,
          status: member.status,
          channel: voterParticipation.channel,
          paper: pilotPaperCheckin.memberId,
        })
        .from(electorateEntry)
        .innerJoin(member, eq(member.id, electorateEntry.memberId))
        .leftJoin(
          voterParticipation,
          and(
            eq(voterParticipation.electionId, electorateEntry.electionId),
            eq(voterParticipation.memberId, electorateEntry.memberId),
          ),
        )
        .leftJoin(
          pilotPaperCheckin,
          and(
            eq(pilotPaperCheckin.electionId, electorateEntry.electionId),
            eq(pilotPaperCheckin.memberId, electorateEntry.memberId),
          ),
        )
        .where(where)
        .orderBy(asc(member.fullName), asc(member.id))
        .limit(VOTER_SEARCH_LIMIT),
    ),
    safeQuery(() =>
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(electorateEntry)
        .innerJoin(member, eq(member.id, electorateEntry.memberId))
        .where(where),
    ),
  ]);
  const total = totals?.n ?? 0;
  await audit.recordAccess(db, {
    actor: staff(actor),
    kind: "search",
    entityType: "member",
    results: total,
    requestId: actor.requestId,
  });
  return {
    ok: true,
    total,
    voters: rows.map((r) => ({
      memberId: r.memberId,
      fullName: r.fullName,
      fwoNumber: r.fwoNumber,
      state:
        r.channel === "MANUAL"
          ? "checked_in"
          : r.channel === "ONLINE"
            ? r.paper
              ? "voted_online_and_paper"
              : "voted_online"
            : "not_voted",
      canVote: r.status === "ACTIVE" || r.status === "INACTIVE",
    })),
  };
}

/**
 * Checks a member in for a paper ballot. Refused if they are already checked in, or voted
 * online; at a pilot an online voter still gets a paper ballot, and the check-in records it
 * (D38): `alreadyVotedOnline` tells the officer. A member not in the electorate is not found
 * (D72). The insert waits for an online vote being recorded for the same member, then sees it,
 * so the two never both succeed (invariant 2).
 */
export async function checkIn(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; memberId: string },
): Promise<ElectionResult<{ alreadyVotedOnline: boolean }>> {
  return run(db, actor, "electionDay", async (tx) => {
    const { electionId, memberId } = input;
    if (!UUID.test(electionId) || !UUID.test(memberId)) throw new Refused("not_found");
    const [row] = await safeQuery(() =>
      tx
        .select({ status: election.status, isPilot: election.isPilot })
        .from(election)
        .where(eq(election.id, electionId)),
    );
    if (!row) throw new Refused("not_found");
    if (row.status !== "VOTING_OPEN") throw new Refused("wrong_status");
    const [entry] = await safeQuery(() =>
      tx
        .select({ memberId: electorateEntry.memberId })
        .from(electorateEntry)
        .where(
          and(eq(electorateEntry.electionId, electionId), eq(electorateEntry.memberId, memberId)),
        ),
    );
    if (!entry) throw new Refused("not_found");

    const recorded = await safeQuery(() =>
      tx
        .insert(voterParticipation)
        .values({ electionId, memberId, channel: "MANUAL", recordedByUserId: actor.userId })
        .onConflictDoNothing()
        .returning({ memberId: voterParticipation.memberId }),
    );
    if (recorded.length > 0) {
      await audit.write(tx, {
        actor: staff(actor),
        action: "election.check_in",
        entityType: "election",
        entityId: electionId,
        after: { memberId, channel: "MANUAL" },
        requestId: actor.requestId,
      });
      return { alreadyVotedOnline: false };
    }

    const [existing] = await safeQuery(() =>
      tx
        .select({ channel: voterParticipation.channel })
        .from(voterParticipation)
        .where(
          and(
            eq(voterParticipation.electionId, electionId),
            eq(voterParticipation.memberId, memberId),
          ),
        ),
    );
    if (existing?.channel !== "ONLINE") throw new Refused("already_checked_in");
    if (!row.isPilot) throw new Refused("already_voted_online");
    const paper = await safeQuery(() =>
      tx
        .insert(pilotPaperCheckin)
        .values({ electionId, memberId, recordedByUserId: actor.userId })
        .onConflictDoNothing()
        .returning({ memberId: pilotPaperCheckin.memberId }),
    );
    if (paper.length === 0) throw new Refused("already_checked_in");
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.pilot_paper_check_in",
      entityType: "election",
      entityId: electionId,
      after: { memberId },
      requestId: actor.requestId,
    });
    return { alreadyVotedOnline: true };
  });
}

// ---------------------------------------------------------------- paper totals (D72)

export interface PaperTallyPosition {
  positionId: string;
  title: string;
  candidates: { candidateId: string; name: string | null; votes: number | null }[];
  abstentions: number | null;
  /** Paper only: null for online totals. */
  spoilt: number | null;
  /** Candidates, abstentions and (on paper) spoilt together; null until entered. */
  ballots: number | null;
  entered: boolean;
  enteredByYou: boolean;
  confirmed: boolean;
}

/** One contested position's totals of one kind, as the totals forms show them. */
export function tallyPosition(
  p: PositionTallies,
  kind: TallyKind,
  userId: string,
): PaperTallyPosition {
  if (p.kept) return keptPosition(p, kind);
  const mine = kind === "paper" ? p.paper : p.online;
  const totals = totalsOf(mine);
  return {
    positionId: p.positionId,
    title: p.title,
    candidates: p.candidates.map((c) => ({
      candidateId: c.candidateId,
      name: c.name,
      votes: totals?.votes[c.candidateId] ?? null,
    })),
    abstentions: totals ? totals.abstentions : null,
    spoilt: totals?.spoilt ?? null,
    ballots: totals?.ballots ?? null,
    entered: mine.length > 0,
    enteredByYou: mine.some((l) => l.enteredByUserId === userId),
    confirmed: isConfirmed(mine),
  };
}

/** A position whose per-candidate counts are removed: the kept totals only (D52, §7.10). */
function keptPosition(p: PositionTallies, kind: TallyKind): PaperTallyPosition {
  const k = p.kept!;
  const entered = kind === "paper" || k.onlineBallots !== null;
  return {
    positionId: p.positionId,
    title: p.title,
    candidates: p.candidates.map((c) => ({
      candidateId: c.candidateId,
      name: c.name,
      votes: null,
    })),
    abstentions: kind === "paper" ? k.paperAbstentions : k.onlineAbstentions,
    spoilt: kind === "paper" ? k.paperSpoilt : null,
    ballots: kind === "paper" ? k.paperBallots : k.onlineBallots,
    entered,
    enteredByYou: false,
    confirmed: entered,
  };
}

/**
 * The contested positions (E3) with the paper totals entered so far, and the turnout to compare
 * them with. Not refused when they differ: at a pilot people outside the electorate vote on
 * paper too (D72).
 */
export async function getPaperTally(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<
  ElectionResult<{
    election: ElectionDaySummary;
    turnout: Turnout;
    positions: PaperTallyPosition[];
  }>
> {
  const day = await getElectionDay(db, actor, electionId);
  if (!day.ok) return day;
  const positions = await readTallies(db, electionId);
  return {
    ...day,
    positions: positions.filter(isContested).map((p) => tallyPosition(p, "paper", actor.userId)),
  };
}

export interface PaperTotals {
  /** Votes by candidate id: exactly the position's accepted candidates. */
  votes: Record<string, number>;
  abstentions: number;
  spoilt: number;
}

/**
 * Enters a position's paper totals after voting closes, or enters them again while they are
 * unconfirmed (the earlier figures stay in the audit entry). Every accepted candidate, the
 * abstentions and the spoilt ballots, in one go.
 */
export function enterPaperTally(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; totals: PaperTotals },
): Promise<ElectionResult<{ ballots: number }>> {
  return enterTally(db, actor, "paper", input);
}

/**
 * Confirms a position's paper totals as entered: a different Election Committee Member from
 * the one who entered them (D72). Final once confirmed; `stale` if they changed since seen.
 */
export function confirmPaperTally(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; seen: PaperTotals },
): Promise<ElectionResult> {
  return confirmTally(db, actor, "paper", input);
}
