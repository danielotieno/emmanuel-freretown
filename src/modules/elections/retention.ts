import { and, eq, isNull, sql } from "drizzle-orm";
import { safeQuery, SafeDatabaseError, type DbOrTx } from "../../db";
import { electionComplaint } from "../../db/schema";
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
import { removalPlan, type RemovalStep } from "./rules";

/**
 * Removal after the result, and complaints (#121, D51–D53, D74, database-design.md §7.10).
 *
 * One week after an election's final result (the last re-run's, D77), the database removes who
 * could vote and who voted,
 * every per-candidate count and the ballots, keeping the totals per position, who was elected and
 * the turnout; two weeks after it, the nominations and unsuccessful candidates. While a complaint
 * is open, nothing of that election is removed. `remove_election_records` and
 * `remove_election_nominations` are the authority, as `redact_expired_registration` is for
 * BR-14: each checks what is due itself, from dates the application can't set, and writes its
 * own audit entry. `removalPlan` mirrors their rules only so that they are called when due.
 */

export interface ElectionRemovalResult {
  /** Elections whose one-week removal ran (D51, D52). */
  records: number;
  /** Elections whose two-week removal ran (D52). */
  nominations: number;
  /** Due, but held by an open complaint (D53). */
  held: number;
  /**
   * An official election's tie, waiting for its re-run's result (D51, D77): its records are kept
   * past the week the privacy notice promises, so the daily job raises it for the operator.
   */
  awaitingRerun: number;
  failed: number;
  /** The SQLSTATE of the first failure, to diagnose it without any personal data. */
  firstFailure?: string;
}

const FUNCTIONS: Record<RemovalStep, string> = {
  records: "remove_election_records",
  nominations: "remove_election_nominations",
};

/**
 * The daily job `elections.remove_records` (database-design.md §6): runs each removal that is
 * due, each in its own transaction, so one failure doesn't stop the rest and is counted in
 * `failed`. Idempotent: a done removal is never due again. The database's clock decides, as the
 * functions' does. Logs carry these counts only.
 */
export async function removeDueElectionRecords(db: DbOrTx): Promise<ElectionRemovalResult> {
  const { rows } = await safeQuery(() =>
    // Times as epoch milliseconds: a raw query returns timestamps as text, in the session's
    // zone, which Date doesn't reliably parse.
    // The final result is the family's (the election and its re-runs, D77), as the functions
    // read it: `election_final_result`. An election's own declaration can only be earlier, so
    // one less than a week old is never due.
    db.execute<{
      id: string;
      final_ms: number;
      records_ms: number | null;
      nominations_ms: number | null;
      complaint_open: boolean;
      settled: boolean;
      now_ms: number;
    }>(sql`
      SELECT e.id,
             (extract(epoch FROM coalesce(f.final_at, e.results_declared_at)) * 1000)::float8 AS final_ms,
             (extract(epoch FROM e.records_removed_at) * 1000)::float8 AS records_ms,
             (extract(epoch FROM e.nominations_removed_at) * 1000)::float8 AS nominations_ms,
             coalesce(f.complaint_open, false) AS complaint_open,
             coalesce(f.settled, false) AS settled,
             (extract(epoch FROM now()) * 1000)::float8 AS now_ms
        FROM election e
        CROSS JOIN LATERAL public.election_final_result(e.id) f
       WHERE e.status = 'RESULTS_DECLARED'
         AND e.nominations_removed_at IS NULL
         AND e.results_declared_at < now() - interval '7 days'
       ORDER BY e.results_declared_at, e.id`),
  );
  const result: ElectionRemovalResult = {
    records: 0,
    nominations: 0,
    held: 0,
    awaitingRerun: 0,
    failed: 0,
  };
  const date = (ms: number | null) => (ms === null ? null : new Date(Number(ms)));
  for (const row of rows) {
    const plan = removalPlan(
      {
        finalResultAt: date(row.final_ms)!,
        recordsRemovedAt: date(row.records_ms),
        nominationsRemovedAt: date(row.nominations_ms),
        complaintOpen: row.complaint_open,
        awaitingRerun: !row.settled,
      },
      date(row.now_ms)!,
    );
    if (plan.kind === "held") result.held += 1;
    if (plan.kind === "awaiting_rerun") result.awaitingRerun += 1;
    if (plan.kind !== "due") continue;
    for (const step of plan.steps) {
      try {
        await safeQuery(() =>
          db.transaction((tx) =>
            // FUNCTIONS is a constant: never anything from input.
            tx.execute(sql`SELECT ${sql.raw(`public.${FUNCTIONS[step]}`)}(${row.id}::uuid)`),
          ),
        );
        result[step] += 1;
      } catch (error) {
        result.failed += 1;
        result.firstFailure ??=
          (error instanceof SafeDatabaseError ? error.sqlState : undefined) ?? "unknown";
        break; // the two-week removal needs the one-week one done
      }
    }
  }
  return result;
}

/**
 * Records that a complaint or appeal about an election's result is open (D53, D74): the
 * election's records are then kept until it is settled. Election Committee Members and Super
 * Administrators, after the results are declared and before the nominations are removed. Holds
 * no text: what it says and who raised it stay on the committee's paper record.
 */
export async function openComplaint(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string },
): Promise<ElectionResult<{ complaintId: string }>> {
  return run(db, actor, "administer", async (tx) => {
    const current = await lockElection(tx, input.electionId);
    if (current.status !== "RESULTS_DECLARED" || current.nominationsRemovedAt) {
      throw new Refused("wrong_status");
    }
    const [row] = await safeQuery(() =>
      tx
        .insert(electionComplaint)
        .values({ electionId: current.id, openedByUserId: actor.userId })
        .onConflictDoNothing()
        .returning({ id: electionComplaint.id }),
    );
    if (!row) throw new Refused("already_recorded");
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.open_complaint",
      entityType: "election",
      entityId: current.id,
      after: { complaintId: row.id },
      requestId: actor.requestId,
    });
    return { complaintId: row.id };
  });
}

/**
 * Records that the open complaint about an election is settled (D53, D74): the next daily run
 * removes whatever has fallen due meanwhile. Election Committee Members and Super
 * Administrators. `complaintId` is the complaint the page showed, so nobody settles another.
 */
export async function settleComplaint(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; complaintId: string },
): Promise<ElectionResult> {
  return run(db, actor, "administer", async (tx) => {
    if (!UUID.test(input.complaintId)) throw new Refused("not_found");
    const current = await lockElection(tx, input.electionId);
    const settled = await safeQuery(() =>
      tx
        .update(electionComplaint)
        .set({ settledByUserId: actor.userId, settledAt: new Date() }) // the guard sets the time
        .where(
          and(
            eq(electionComplaint.id, input.complaintId),
            eq(electionComplaint.electionId, current.id),
            isNull(electionComplaint.settledAt),
          ),
        )
        .returning({ id: electionComplaint.id }),
    );
    if (settled.length === 0) throw new Refused("not_found");
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.settle_complaint",
      entityType: "election",
      entityId: current.id,
      after: { complaintId: input.complaintId },
      requestId: actor.requestId,
    });
    return {};
  });
}
