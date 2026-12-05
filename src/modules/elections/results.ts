import { eq } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import { election, electionTurnout } from "../../db/schema";
import * as audit from "../audit";
import {
  lockElection,
  Refused,
  run,
  staff,
  UUID,
  type ElectionActor,
  type ElectionResult,
} from "./admin";
import { countBallots } from "./ballots";
import {
  getElectionDay,
  tallyPosition,
  type ElectionDaySummary,
  type PaperTallyPosition,
  type Turnout,
} from "./election-day";
import { mayDo, outcomeOf, sameWinner, type ElectionStatus, type Outcome } from "./rules";
import {
  isConfirmed,
  isContested,
  readTallies,
  resultsOf,
  totalsOf,
  type PositionResult,
} from "./tallies";
import { confirmTally, enterTally } from "./tally-entry";

/**
 * Results (#36, database-design.md §7.9, ADR 0004 §3, §7): online ballots against online
 * participation, online totals entered and confirmed by two Election Committee Members, a
 * pilot's comparison with paper (Q27), the results an election's tally gives, and the record
 * that the keyholders destroyed the key. At a pilot the online side stays sealed until the paper
 * result is declared (D38, invariant 7). Each function checks who may do it (rule 1).
 */

export interface OnlineTotals {
  /** Votes by candidate id: exactly the position's standing candidates. */
  votes: Record<string, number>;
  abstentions: number;
}

/** One contested position at a pilot: online beside paper (Q27). */
export interface Comparison {
  positionId: string;
  title: string;
  candidates: { candidateId: string; name: string | null; online: number; paper: number }[];
  abstentions: { online: number; paper: number };
  spoilt: number;
  ballots: { online: number; paper: number };
  /** Who each puts first: one name, or those tied. */
  online: Outcome;
  paper: Outcome;
  /** The same candidate wins, or the same candidates tie. */
  agree: boolean;
}

export interface OnlineTally {
  election: ElectionDaySummary;
  turnout: Turnout;
  /** Shuffled online ballots (`count_ballots`), or null before the shuffle. */
  ballots: number | null;
  /** A pilot before its paper result: nothing online is shown, entered or exported (D38). */
  sealed: boolean;
  /** Online totals may be entered and confirmed now. */
  editable: boolean;
  /** Each contested position's online totals; empty while sealed. */
  positions: PaperTallyPosition[];
  /** A pilot's, once declared: each position whose online totals are confirmed. */
  comparison: Comparison[] | null;
}

/** May the online side of this election be seen (invariant 7)? */
function sealed(e: { isPilot: boolean; status: ElectionStatus }): boolean {
  return e.isPilot && e.status !== "RESULTS_DECLARED";
}

/**
 * The online side of an election after voting closes, for Election Committee Members: ballots
 * against participation (D57), the online totals, and at a pilot the comparison with paper.
 */
export async function getOnlineTally(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<OnlineTally>> {
  if (!mayDo(actor.grants, "keysAndBallots")) return { ok: false, reason: "forbidden" };
  const day = await getElectionDay(db, actor, electionId);
  if (!day.ok) return day;
  const e = day.election;
  if (!e.onlineVoting) return { ok: false, reason: "not_found" };
  const ballots = e.ballotsShuffled ? await countBallots(db, actor, electionId) : null;
  const isSealed = sealed(e);
  const editable =
    e.ballotsShuffled && e.status === (e.isPilot ? "RESULTS_DECLARED" : "VOTING_CLOSED");
  const positions = isSealed ? [] : (await readTallies(db, electionId)).filter(isContested);
  return {
    ok: true,
    election: e,
    turnout: day.turnout,
    ballots: ballots?.ok ? ballots.count : null,
    sealed: isSealed,
    editable,
    positions: positions.map((p) => tallyPosition(p, "online", actor.userId)),
    comparison:
      e.isPilot && !isSealed
        ? positions
            .filter((p) => isConfirmed(p.online) && isConfirmed(p.paper))
            .map((p) => {
              const online = totalsOf(p.online)!;
              const paper = totalsOf(p.paper)!;
              const ids = p.candidates.map((c) => c.candidateId);
              const onlineOutcome = outcomeOf(ids, online.votes);
              const paperOutcome = outcomeOf(ids, paper.votes);
              return {
                positionId: p.positionId,
                title: p.title,
                candidates: p.candidates.map((c) => ({
                  ...c,
                  online: online.votes[c.candidateId] ?? 0,
                  paper: paper.votes[c.candidateId] ?? 0,
                })),
                abstentions: { online: online.abstentions, paper: paper.abstentions },
                spoilt: paper.spoilt ?? 0,
                ballots: { online: online.ballots, paper: paper.ballots },
                online: onlineOutcome,
                paper: paperOutcome,
                agree: sameWinner(onlineOutcome, paperOutcome),
              };
            })
        : null,
  };
}

/**
 * Enters a position's online totals from the offline tally sheet, or enters them again while
 * unconfirmed: at an official election after the shuffle, at a pilot after its paper result.
 */
export function enterOnlineTally(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; totals: OnlineTotals },
): Promise<ElectionResult<{ ballots: number }>> {
  return enterTally(db, actor, "online", input);
}

/** Confirms a position's online totals: another committee member than who entered them. */
export function confirmOnlineTally(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; seen: OnlineTotals },
): Promise<ElectionResult> {
  return confirmTally(db, actor, "online", input);
}

/**
 * Records that the keyholders destroyed the key file, its printed copy and every written copy
 * of the passphrase (ADR 0004 §7, `election.destroy_key`): once, after the results are
 * declared, for an election with a key. Election Committee Members only.
 */
export async function recordKeyDestroyed(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string },
): Promise<ElectionResult> {
  return run(db, actor, "keysAndBallots", async (tx) => {
    const current = await lockElection(tx, input.electionId);
    if (current.status !== "RESULTS_DECLARED" || !current.publicKey) {
      throw new Refused("wrong_status");
    }
    if (current.keyDestroyedAt) throw new Refused("already_recorded");
    await safeQuery(() =>
      tx
        .update(election)
        .set({
          keyDestroyedByUserId: actor.userId,
          keyDestroyedAt: new Date(), // the guard sets the database clock's time
          updatedAt: new Date(),
          version: current.version + 1,
        })
        .where(eq(election.id, current.id)),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.destroy_key",
      entityType: "election",
      entityId: current.id,
      after: { recorded: true },
      requestId: actor.requestId,
    });
    return {};
  });
}

export interface ElectionResults {
  status: ElectionStatus;
  isPilot: boolean;
  /** The final result's date (D51–D53): at a pilot, the paper result's. */
  resultsDeclaredAt: Date | null;
  /** Before the tally: how many contested positions have confirmed totals. */
  progress: { contested: number; paperConfirmed: number; onlineConfirmed: number | null };
  /** From the tally on: each position's result. At a pilot, paper alone. */
  results: PositionResult[] | null;
  /** Recorded at the declaration (D53). */
  turnout: {
    eligible: number;
    votedOnline: number;
    votedManual: number;
    votedBoth: number | null;
  } | null;
}

/**
 * An election's results as its page shows them to whoever tallies and declares it (Election
 * Committee Members and Super Administrators): progress until the tally, then each position's
 * result. Online votes count only at an official election; a pilot's result is paper alone, and
 * its online side stays with the committee (D57, `getOnlineTally`).
 */
export async function getResults(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<ElectionResults>> {
  if (!mayDo(actor.grants, "administer")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  const [row] = await safeQuery(() =>
    db.select().from(election).where(eq(election.id, electionId)),
  );
  if (!row) return { ok: false, reason: "not_found" };
  const withOnline = !row.isPilot && row.onlineVoting;
  const all = await readTallies(db, electionId);
  const positions = all.filter(isContested);
  const tallied = row.status === "TALLIED" || row.status === "RESULTS_DECLARED";
  const [turnout] = await safeQuery(() =>
    db
      .select({
        eligible: electionTurnout.eligible,
        votedOnline: electionTurnout.votedOnline,
        votedManual: electionTurnout.votedManual,
        votedBoth: electionTurnout.votedBoth,
      })
      .from(electionTurnout)
      .where(eq(electionTurnout.electionId, electionId)),
  );
  return {
    ok: true,
    status: row.status,
    isPilot: row.isPilot,
    resultsDeclaredAt: row.resultsDeclaredAt,
    progress: {
      contested: positions.length,
      paperConfirmed: positions.filter((p) => isConfirmed(p.paper)).length,
      onlineConfirmed: withOnline ? positions.filter((p) => isConfirmed(p.online)).length : null,
    },
    results: tallied ? resultsOf(all, withOnline) : null,
    turnout: turnout ?? null,
  };
}
