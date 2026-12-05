import { and, asc, eq, inArray } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import { candidate, member, onlineTally, paperTally, position } from "../../db/schema";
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

export interface PositionTallies {
  positionId: string;
  title: string;
  /** Standing candidates (not withdrawn), by name. */
  candidates: { candidateId: string; name: string | null }[];
  paper: TallyLineRow[];
  online: TallyLineRow[];
}

/** Every position of the election in its order, with its standing candidates and both tallies. */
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
          inArray(candidate.status, [...STANDING_STATUSES]),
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
  return positions.map((p) => ({
    positionId: p.id,
    title: p.title,
    candidates: candidates
      .filter((c) => c.positionId === p.id)
      .map((c) => ({ candidateId: c.id, name: c.name })),
    paper: paper.filter((l) => l.positionId === p.id),
    online: online.filter((l) => l.positionId === p.id),
  }));
}

/** E3: only a position with two or more standing candidates has a vote and a tally. */
export function isContested(p: PositionTallies): boolean {
  return p.candidates.length >= 2;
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
        outcome: outcomeOf(ids, null),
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
      outcome: outcomeOf(ids, votes),
    };
  });
}
