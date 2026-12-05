import { and, asc, eq, inArray } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import {
  candidate,
  election,
  member,
  onlineTally,
  paperTally,
  position,
  positionTotals,
} from "../../db/schema";
import { addVotes, outcomeOf, STANDING_STATUSES, type Outcome } from "./rules";

/**
 * Reading an election's tallies (database-design.md §7.7, §7.9): each position's standing
 * candidates with its paper and online totals, and the results they give. No authorisation
 * here: the callers check who may see them (rule 1). Imports nothing from the module's other
 * files, so the lifecycle (admin.ts) and the pages' readers can both use it.
 */

export type TallyKind = "paper" | "online";

export interface TallyLineRow {
  positionId: string;
  line: "CANDIDATE" | "ABSTAIN" | "SPOILT";
  candidateId: string | null;
  votes: number;
  enteredByUserId: string;
  confirmedAt: Date | null;
}

/** A contested position's totals, kept once its per-candidate counts are removed (§7.10). */
export interface KeptTotals {
  paperBallots: number;
  paperAbstentions: number;
  paperSpoilt: number;
  /** Null without confirmed online totals. */
  onlineBallots: number | null;
  onlineAbstentions: number | null;
  /** A pilot's comparison with paper (Q27); null when not compared. */
  onlineAgrees: boolean | null;
}

export interface PositionTallies {
  positionId: string;
  title: string;
  /**
   * Standing candidates (not withdrawn), by name. Once the per-candidate counts are removed,
   * only who was elected (at a pilot, who tied): unsuccessful candidates leave the results then (D52).
   */
  candidates: { candidateId: string; name: string | null }[];
  paper: TallyLineRow[];
  online: TallyLineRow[];
  /** Set once the election's records are removed (D52, §7.10); the counts are gone then. */
  kept: KeptTotals | null;
}

/**
 * Every position of the election in its order, with its standing candidates and both tallies,
 * or, once the election's records are removed (§7.10), who was elected (or tied) and the kept totals.
 */
export async function readTallies(db: DbOrTx, electionId: string): Promise<PositionTallies[]> {
  const lineColumns = (t: typeof paperTally | typeof onlineTally) => ({
    positionId: t.positionId,
    line: t.line,
    candidateId: t.candidateId,
    votes: t.votes,
    enteredByUserId: t.enteredByUserId,
    confirmedAt: t.confirmedAt,
  });
  // One after another: `db` may be a transaction, whose one connection runs one query at a time.
  const [state] = await safeQuery(() =>
    db
      .select({ recordsRemovedAt: election.recordsRemovedAt })
      .from(election)
      .where(eq(election.id, electionId)),
  );
  const removed = Boolean(state?.recordsRemovedAt);
  const positions = await safeQuery(() =>
    db
      .select({ id: position.id, title: position.title })
      .from(position)
      .where(eq(position.electionId, electionId))
      .orderBy(asc(position.sortOrder)),
  );
  const candidates = await safeQuery(() =>
    db
      .select({ id: candidate.id, positionId: candidate.positionId, name: member.fullName })
      .from(candidate)
      .innerJoin(member, eq(member.id, candidate.memberId))
      .where(
        and(
          eq(candidate.electionId, electionId),
          removed
            ? inArray(candidate.status, ["ELECTED", "TIED"])
            : inArray(candidate.status, [...STANDING_STATUSES]),
        ),
      )
      .orderBy(asc(member.fullName), asc(candidate.id)),
  );
  const paper = await safeQuery(() =>
    db
      .select(lineColumns(paperTally))
      .from(paperTally)
      .where(eq(paperTally.electionId, electionId)),
  );
  const online = await safeQuery(() =>
    db
      .select(lineColumns(onlineTally))
      .from(onlineTally)
      .where(eq(onlineTally.electionId, electionId)),
  );
  const kept = removed
    ? await safeQuery(() =>
        db
          .select({
            positionId: positionTotals.positionId,
            paperBallots: positionTotals.paperBallots,
            paperAbstentions: positionTotals.paperAbstentions,
            paperSpoilt: positionTotals.paperSpoilt,
            onlineBallots: positionTotals.onlineBallots,
            onlineAbstentions: positionTotals.onlineAbstentions,
            onlineAgrees: positionTotals.onlineAgrees,
          })
          .from(positionTotals)
          .where(eq(positionTotals.electionId, electionId)),
      )
    : [];
  return positions.map((p) => {
    const k = kept.find((row) => row.positionId === p.id);
    return {
      positionId: p.id,
      title: p.title,
      candidates: candidates
        .filter((c) => c.positionId === p.id)
        .map((c) => ({ candidateId: c.id, name: c.name })),
      paper: paper.filter((l) => l.positionId === p.id),
      online: online.filter((l) => l.positionId === p.id),
      kept: k
        ? {
            paperBallots: k.paperBallots,
            paperAbstentions: k.paperAbstentions,
            paperSpoilt: k.paperSpoilt,
            onlineBallots: k.onlineBallots,
            onlineAbstentions: k.onlineAbstentions,
            onlineAgrees: k.onlineAgrees,
          }
        : null,
    };
  });
}

/**
 * E3: only a position with two or more standing candidates has a vote and a tally. Once the
 * counts are removed, a position whose totals are kept was contested.
 */
export function isContested(p: PositionTallies): boolean {
  return p.kept !== null || p.candidates.length >= 2;
}

/** A position's lines are confirmed together: confirmed when there are some and none is open. */
export function isConfirmed(lines: readonly TallyLineRow[]): boolean {
  return lines.length > 0 && lines.every((l) => l.confirmedAt !== null);
}

export interface Totals {
  /** Votes by candidate id. */
  votes: Record<string, number>;
  abstentions: number;
  /** Paper only. */
  spoilt: number | null;
  /** Everything together: the ballots the tally accounts for. */
  ballots: number;
}

/** A tally's figures, or null when nothing is entered. */
export function totalsOf(lines: readonly TallyLineRow[]): Totals | null {
  if (lines.length === 0) return null;
  const votes: Record<string, number> = {};
  for (const l of lines) if (l.line === "CANDIDATE") votes[l.candidateId!] = l.votes;
  const of = (line: "ABSTAIN" | "SPOILT") => lines.find((l) => l.line === line)?.votes ?? null;
  return {
    votes,
    abstentions: of("ABSTAIN") ?? 0,
    spoilt: of("SPOILT"),
    ballots: lines.reduce((sum, l) => sum + l.votes, 0),
  };
}

export interface PositionResult {
  positionId: string;
  title: string;
  candidates: {
    candidateId: string;
    name: string | null;
    paper: number | null;
    /** Null at a pilot, or without online voting: the result is paper alone. */
    online: number | null;
    total: number | null;
  }[];
  abstentions: number | null;
  spoilt: number | null;
  /** Every ballot counted for the position: kept once the per-candidate counts are removed. */
  ballots: number | null;
  outcome: Outcome;
}

/**
 * The result of each position (§7.9): paper plus online when `withOnline` (an official election
 * with online voting), paper alone otherwise (a pilot, or check-in only). For a contested
 * position, the totals used must be entered; the guard makes sure they are confirmed before the
 * tally.
 */
export function resultsOf(
  positions: readonly PositionTallies[],
  withOnline: boolean,
): PositionResult[] {
  return positions.map((p) => {
    const ids = p.candidates.map((c) => c.candidateId);
    if (!isContested(p)) {
      return {
        positionId: p.positionId,
        title: p.title,
        candidates: p.candidates.map((c) => ({ ...c, paper: null, online: null, total: null })),
        abstentions: null,
        spoilt: null,
        ballots: null,
        outcome: outcomeOf(ids, null),
      };
    }
    if (p.kept) {
      // The counts are removed (D52): who was elected (or, at a pilot, who tied), and the totals.
      const k = p.kept;
      return {
        positionId: p.positionId,
        title: p.title,
        candidates: p.candidates.map((c) => ({ ...c, paper: null, online: null, total: null })),
        abstentions: k.paperAbstentions + (withOnline ? (k.onlineAbstentions ?? 0) : 0),
        spoilt: k.paperSpoilt,
        ballots: k.paperBallots + (withOnline ? (k.onlineBallots ?? 0) : 0),
        outcome: keptOutcome(ids),
      };
    }
    const paper = totalsOf(p.paper);
    const online = withOnline ? totalsOf(p.online) : null;
    const votes = addVotes(paper?.votes ?? {}, online?.votes ?? {});
    return {
      positionId: p.positionId,
      title: p.title,
      candidates: p.candidates.map((c) => ({
        ...c,
        paper: paper?.votes[c.candidateId] ?? null,
        online: online ? (online.votes[c.candidateId] ?? null) : null,
        total: votes[c.candidateId] ?? null,
      })),
      abstentions: paper || online ? (paper?.abstentions ?? 0) + (online?.abstentions ?? 0) : null,
      spoilt: paper?.spoilt ?? null,
      ballots: paper || online ? (paper?.ballots ?? 0) + (online?.ballots ?? 0) : null,
      outcome: outcomeOf(ids, votes),
    };
  });
}

/** Who a position's kept candidates say came first: the one elected, those tied, or nobody. */
function keptOutcome(ids: string[]): Outcome {
  if (ids.length === 0) return { kind: "vacant" };
  return ids.length === 1 ? { kind: "elected", elected: ids[0]! } : { kind: "tied", tied: ids };
}
