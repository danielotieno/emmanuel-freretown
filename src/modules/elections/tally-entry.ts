import { and, eq, inArray, sql } from "drizzle-orm";
import { safeQuery, type DbOrTx, type Transaction } from "../../db";
import type { election } from "../../db/schema";
import { candidate, onlineTally, paperTally, position } from "../../db/schema";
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
import { STANDING_STATUSES } from "./rules";
import type { TallyKind } from "./tallies";

/**
 * Entering and confirming a position's totals, paper (#35, D72) or online (#36, ADR 0004 §3):
 * one Election Committee Member enters every standing candidate's votes and the abstentions
 * (and, on paper, the spoilt ballots) together; another confirms them. The guards
 * (`paper_tally_guard`, `online_tally_guard`) decide when, whatever the caller does; this
 * checks first, so the member sees a plain reason.
 */

const MAX_VOTES = 100_000;

export interface TallyTotals {
  /** Votes by candidate id: exactly the position's standing candidates. */
  votes: Record<string, number>;
  abstentions: number;
  /** Paper only; ignored for online totals. */
  spoilt?: number;
}

/**
 * The online tally's table has paper_tally's columns, and its line is never SPOILT: the two
 * share this code, so it is typed as paper_tally's.
 */
const TABLES = {
  paper: paperTally,
  online: onlineTally as unknown as typeof paperTally,
};

const AUDIT_NOUN = { paper: "paper_tally", online: "online_tally" } as const;

const isCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_VOTES;

/** May this kind of totals be entered or confirmed now (§7.7, §7.9)? */
function open(kind: TallyKind, e: typeof election.$inferSelect): boolean {
  if (kind === "paper") return e.status === "VOTING_CLOSED";
  return (
    e.onlineVoting &&
    e.ballotsShuffledAt !== null &&
    e.status === (e.isPilot ? "RESULTS_DECLARED" : "VOTING_CLOSED")
  );
}

async function standing(tx: Transaction, electionId: string, positionId: string) {
  const [place] = await safeQuery(() =>
    tx
      .select({ id: position.id })
      .from(position)
      .where(and(eq(position.id, positionId), eq(position.electionId, electionId))),
  );
  if (!place) throw new Refused("not_found");
  return safeQuery(() =>
    tx
      .select({ id: candidate.id })
      .from(candidate)
      .where(
        and(
          eq(candidate.positionId, positionId),
          inArray(candidate.status, [...STANDING_STATUSES]),
        ),
      ),
  );
}

/**
 * Enters a position's totals, or enters them again while they are unconfirmed (the earlier
 * figures stay in the audit entry).
 */
export async function enterTally(
  db: DbOrTx,
  actor: ElectionActor,
  kind: TallyKind,
  input: { electionId: string; positionId: string; totals: TallyTotals },
): Promise<ElectionResult<{ ballots: number }>> {
  const work = kind === "paper" ? "electionDay" : "keysAndBallots";
  return run(db, actor, work, async (tx) => {
    const { electionId, positionId, totals } = input;
    const table = TABLES[kind];
    if (!UUID.test(positionId)) throw new Refused("not_found");
    const counts = [
      ...Object.values(totals.votes),
      totals.abstentions,
      ...(kind === "paper" ? [totals.spoilt] : []),
    ];
    if (!counts.every(isCount)) throw new Refused("invalid");
    const current = await lockElection(tx, electionId);
    if (!open(kind, current)) throw new Refused("wrong_status");
    const candidates = await standing(tx, electionId, positionId);
    if (candidates.length < 2) throw new Refused("unopposed");
    const named = Object.keys(totals.votes);
    if (named.length !== candidates.length || !candidates.every((c) => named.includes(c.id))) {
      throw new Refused("incomplete");
    }

    const existing = await safeQuery(() =>
      tx.select().from(table).where(eq(table.positionId, positionId)),
    );
    if (existing.some((l) => l.confirmedAt !== null)) throw new Refused("confirmed");
    const lines = [
      ...candidates.map((c) => ({
        line: "CANDIDATE" as const,
        candidateId: c.id as string | null,
        votes: totals.votes[c.id]!,
      })),
      { line: "ABSTAIN" as const, candidateId: null, votes: totals.abstentions },
      ...(kind === "paper"
        ? [{ line: "SPOILT" as const, candidateId: null, votes: totals.spoilt! }]
        : []),
    ];
    if (existing.length === 0) {
      await safeQuery(() =>
        tx
          .insert(table)
          .values(
            lines.map((l) => ({ ...l, electionId, positionId, enteredByUserId: actor.userId })),
          ),
      );
    } else {
      for (const l of lines) {
        await safeQuery(() =>
          tx
            .update(table)
            .set({ votes: l.votes, enteredByUserId: actor.userId })
            .where(
              and(
                eq(table.positionId, positionId),
                eq(table.line, l.line),
                l.candidateId ? eq(table.candidateId, l.candidateId) : sql`true`,
              ),
            ),
        );
      }
    }
    // Paper: the figures, whose per-candidate counts #121 removes with the candidate lines (D52).
    // Online: only the ballots they account for. The votes per candidate are the committee's
    // alone (D57), and the audit log is the Super Administrator's (§7.9).
    const figures = (
      rows: { line: string; candidateId: string | null; votes: number }[],
    ): audit.AuditValues =>
      kind === "paper"
        ? {
            votes: Object.fromEntries(
              rows.filter((l) => l.candidateId).map((l) => [l.candidateId!, l.votes]),
            ),
            abstentions: rows.find((l) => l.line === "ABSTAIN")?.votes ?? 0,
            spoilt: rows.find((l) => l.line === "SPOILT")?.votes ?? 0,
          }
        : { ballots: rows.reduce((sum, l) => sum + l.votes, 0) };
    await audit.write(tx, {
      actor: staff(actor),
      action: `election.enter_${AUDIT_NOUN[kind]}`,
      entityType: "election",
      entityId: electionId,
      before: existing.length ? { positionId, ...figures(existing) } : undefined,
      after: { positionId, ...figures(lines) },
      requestId: actor.requestId,
    });
    return { ballots: lines.reduce((sum, l) => sum + l.votes, 0) };
  });
}

/**
 * Confirms a position's totals as entered: a different Election Committee Member from the one
 * who entered them. Final once confirmed. `seen` is the figures the member checked: if the
 * stored totals are no longer those (entered again in the meantime), nothing is confirmed
 * (`stale`), so nobody confirms figures they never saw.
 */
export async function confirmTally(
  db: DbOrTx,
  actor: ElectionActor,
  kind: TallyKind,
  input: { electionId: string; positionId: string; seen: TallyTotals },
): Promise<ElectionResult> {
  const work = kind === "paper" ? "electionDay" : "keysAndBallots";
  return run(db, actor, work, async (tx) => {
    const { electionId, positionId, seen } = input;
    const table = TABLES[kind];
    if (!UUID.test(positionId)) throw new Refused("not_found");
    const current = await lockElection(tx, electionId);
    if (!open(kind, current)) throw new Refused("wrong_status");
    const lines = await safeQuery(() =>
      tx
        .select()
        .from(table)
        .where(and(eq(table.positionId, positionId), eq(table.electionId, electionId))),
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
        .update(table)
        .set({ confirmedByUserId: actor.userId })
        .where(eq(table.positionId, positionId)),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: `election.confirm_${AUDIT_NOUN[kind]}`,
      entityType: "election",
      entityId: electionId,
      after: { positionId },
      requestId: actor.requestId,
    });
    return {};
  });
}
