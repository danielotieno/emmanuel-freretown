import { and, asc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import {
  candidate,
  election,
  electorateEntry,
  member,
  paperTally,
  pilotPaperCheckin,
  position,
  voterParticipation,
} from "../../db/schema";
import * as audit from "../audit";
import { readFwoNumber } from "../membership";
import {
  lockElection,
  Refused,
  run,
  staff,
  UUID,
  type ElectionActor,
  type ElectionResult,
} from "./admin";
import { mayDo, type ElectionStatus } from "./rules";

/**
 * Election day (#35, database-design.md §7.7): an Election Committee Member checks members in
 * for a paper ballot, and after voting closes one enters the paper totals and another confirms
 * them (D72). Each function checks who may do it (rule 1) and writes its audit entry in the same
 * transaction (rule 4). The database refuses a second participation, a vote outside
 * VOTING_OPEN, a member who can no longer vote (D71) and a change to confirmed totals, whatever
 * the caller does.
 */

const VOTER_SEARCH_LIMIT = 20;
const MAX_VOTES = 100_000;

export interface ElectionDaySummary {
  id: string;
  title: string;
  status: ElectionStatus;
  isPilot: boolean;
  onlineVoting: boolean;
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
};

/** The elections with voting open (check-in) or just closed (paper totals), oldest first. */
export async function listElectionDay(
  db: DbOrTx,
  actor: ElectionActor,
): Promise<ElectionResult<{ elections: ElectionDaySummary[] }>> {
  if (!mayDo(actor.grants, "electionDay")) return { ok: false, reason: "forbidden" };
  const elections = await safeQuery(() =>
    db
      .select(summaryColumns)
      .from(election)
      .where(inArray(election.status, ["VOTING_OPEN", "VOTING_CLOSED"]))
      .orderBy(asc(election.createdAt), asc(election.title)),
  );
  return { ok: true, elections };
}

async function turnoutOf(db: DbOrTx, electionId: string): Promise<Turnout> {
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
  spoilt: number | null;
  /** Candidates, abstentions and spoilt together; null until entered. */
  ballots: number | null;
  entered: boolean;
  enteredByYou: boolean;
  confirmed: boolean;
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
  const [positions, candidates, lines] = await Promise.all([
    safeQuery(() =>
      db
        .select({ id: position.id, title: position.title })
        .from(position)
        .where(eq(position.electionId, electionId))
        .orderBy(asc(position.sortOrder)),
    ),
    safeQuery(() =>
      db
        .select({ id: candidate.id, positionId: candidate.positionId, name: member.fullName })
        .from(candidate)
        .innerJoin(member, eq(member.id, candidate.memberId))
        .where(and(eq(candidate.electionId, electionId), eq(candidate.status, "ACCEPTED")))
        .orderBy(asc(member.fullName), asc(candidate.id)),
    ),
    safeQuery(() => db.select().from(paperTally).where(eq(paperTally.electionId, electionId))),
  ]);
  return {
    ...day,
    positions: positions
      .map((p) => ({ ...p, candidates: candidates.filter((c) => c.positionId === p.id) }))
      .filter((p) => p.candidates.length >= 2)
      .map((p) => {
        const mine = lines.filter((l) => l.positionId === p.id);
        const votesOf = (line: "ABSTAIN" | "SPOILT") =>
          mine.find((l) => l.line === line)?.votes ?? null;
        return {
          positionId: p.id,
          title: p.title,
          candidates: p.candidates.map((c) => ({
            candidateId: c.id,
            name: c.name,
            votes: mine.find((l) => l.candidateId === c.id)?.votes ?? null,
          })),
          abstentions: votesOf("ABSTAIN"),
          spoilt: votesOf("SPOILT"),
          ballots: mine.length ? mine.reduce((sum, l) => sum + l.votes, 0) : null,
          entered: mine.length > 0,
          enteredByYou: mine.some((l) => l.enteredByUserId === actor.userId),
          confirmed: mine.some((l) => l.confirmedAt !== null),
        };
      }),
  };
}

export interface PaperTotals {
  /** Votes by candidate id: exactly the position's accepted candidates. */
  votes: Record<string, number>;
  abstentions: number;
  spoilt: number;
}

const isCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_VOTES;

/**
 * Enters a position's paper totals after voting closes, or enters them again while they are
 * unconfirmed (the earlier figures stay in the audit entry). Every accepted candidate, the
 * abstentions and the spoilt ballots, in one go.
 */
export async function enterPaperTally(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; totals: PaperTotals },
): Promise<ElectionResult<{ ballots: number }>> {
  return run(db, actor, "electionDay", async (tx) => {
    const { electionId, positionId, totals } = input;
    if (!UUID.test(positionId)) throw new Refused("not_found");
    const counts = [...Object.values(totals.votes), totals.abstentions, totals.spoilt];
    if (!counts.every(isCount)) throw new Refused("invalid");
    const current = await lockElection(tx, electionId);
    if (current.status !== "VOTING_CLOSED") throw new Refused("wrong_status");
    const [place] = await safeQuery(() =>
      tx
        .select({ id: position.id })
        .from(position)
        .where(and(eq(position.id, positionId), eq(position.electionId, electionId))),
    );
    if (!place) throw new Refused("not_found");
    const accepted = await safeQuery(() =>
      tx
        .select({ id: candidate.id })
        .from(candidate)
        .where(and(eq(candidate.positionId, positionId), eq(candidate.status, "ACCEPTED"))),
    );
    if (accepted.length < 2) throw new Refused("unopposed");
    const named = Object.keys(totals.votes);
    if (named.length !== accepted.length || !accepted.every((c) => named.includes(c.id))) {
      throw new Refused("incomplete");
    }

    const existing = await safeQuery(() =>
      tx.select().from(paperTally).where(eq(paperTally.positionId, positionId)),
    );
    if (existing.some((l) => l.confirmedAt !== null)) throw new Refused("confirmed");
    const lines = [
      ...accepted.map((c) => ({
        line: "CANDIDATE" as const,
        candidateId: c.id as string | null,
        votes: totals.votes[c.id]!,
      })),
      { line: "ABSTAIN" as const, candidateId: null, votes: totals.abstentions },
      { line: "SPOILT" as const, candidateId: null, votes: totals.spoilt },
    ];
    if (existing.length === 0) {
      await safeQuery(() =>
        tx
          .insert(paperTally)
          .values(
            lines.map((l) => ({ ...l, electionId, positionId, enteredByUserId: actor.userId })),
          ),
      );
    } else {
      for (const l of lines) {
        await safeQuery(() =>
          tx
            .update(paperTally)
            .set({ votes: l.votes, enteredByUserId: actor.userId })
            .where(
              and(
                eq(paperTally.positionId, positionId),
                eq(paperTally.line, l.line),
                l.candidateId ? eq(paperTally.candidateId, l.candidateId) : sql`true`,
              ),
            ),
        );
      }
    }
    const before = existing.length
      ? {
          votes: Object.fromEntries(
            existing.filter((l) => l.candidateId).map((l) => [l.candidateId!, l.votes]),
          ),
          abstentions: existing.find((l) => l.line === "ABSTAIN")?.votes ?? 0,
          spoilt: existing.find((l) => l.line === "SPOILT")?.votes ?? 0,
        }
      : undefined;
    // Per-candidate counts: removed from the audit log with the tally's candidate lines (D52, #121).
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.enter_paper_tally",
      entityType: "election",
      entityId: electionId,
      before: before && { positionId, ...before },
      after: {
        positionId,
        votes: { ...totals.votes },
        abstentions: totals.abstentions,
        spoilt: totals.spoilt,
      },
      requestId: actor.requestId,
    });
    return { ballots: counts.reduce((sum, n) => sum + n, 0) };
  });
}

/**
 * Confirms a position's paper totals as entered: a different Election Committee Member from
 * the one who entered them (D72). Final once confirmed. `seen` is the figures the officer
 * checked against the count: if the stored totals are no longer those (entered again in the
 * meantime), nothing is confirmed (`stale`), so nobody confirms figures they never saw.
 */
export async function confirmPaperTally(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; seen: PaperTotals },
): Promise<ElectionResult> {
  return run(db, actor, "electionDay", async (tx) => {
    const { electionId, positionId, seen } = input;
    if (!UUID.test(positionId)) throw new Refused("not_found");
    const current = await lockElection(tx, electionId);
    if (current.status !== "VOTING_CLOSED") throw new Refused("wrong_status");
    const lines = await safeQuery(() =>
      tx
        .select()
        .from(paperTally)
        .where(and(eq(paperTally.positionId, positionId), eq(paperTally.electionId, electionId))),
    );
    if (lines.length === 0) throw new Refused("nothing_entered");
    if (lines.some((l) => l.confirmedAt !== null)) throw new Refused("confirmed");
    if (lines.some((l) => l.enteredByUserId === actor.userId)) throw new Refused("same_officer");
    const candidateLines = lines.filter((l) => l.line === "CANDIDATE");
    const asSeen =
      Object.keys(seen.votes).length === candidateLines.length &&
      lines.every(
        (l) =>
          l.votes ===
          (l.line === "ABSTAIN"
            ? seen.abstentions
            : l.line === "SPOILT"
              ? seen.spoilt
              : seen.votes[l.candidateId!]),
      );
    if (!asSeen) throw new Refused("stale");
    await safeQuery(() =>
      tx
        .update(paperTally)
        .set({ confirmedByUserId: actor.userId })
        .where(eq(paperTally.positionId, positionId)),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.confirm_paper_tally",
      entityType: "election",
      entityId: electionId,
      after: { positionId },
      requestId: actor.requestId,
    });
    return {};
  });
}
