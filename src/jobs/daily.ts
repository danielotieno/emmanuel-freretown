import { purgeExpiredStaffRows } from "../modules/access";
import {
  redactClosedMembers,
  redactExpiredRegistrations,
  type RedactionResult,
} from "../modules/audit";
import {
  checkSmsBalance,
  isSmsConfigured,
  purgeOldSms,
  smsProviderFromEnv,
  sweepPendingSms,
  type JobQueue,
} from "../modules/notifications";
import { removeDueElectionRecords } from "../modules/elections";
import { SafeError, type Logger } from "../modules/observability";
import { purgeExpiredChallenges, purgeExpiredRateLimits } from "../modules/verification";
import type { Database, DbHandle } from "../db";

/**
 * What a job reports: counts such as `{ deleted: 3 }`, plus safe codes such as a SQLSTATE.
 * A non-zero `failed` marks the job as partly failed. A non-zero `attention` raises an alert
 * without failing it: something the operator must act on. Never personal data.
 */
export type JobResult = Record<string, number | string>;

/** What a job may need besides the database: the Worker's env (secrets) and the job queue. */
export interface JobContext {
  env: Record<string, unknown>;
  jobs: JobQueue;
}

export interface DailyJob {
  /** The job's name in database-design.md §6, e.g. "otp.purge". */
  name: string;
  run(db: Database, ctx: JobContext): Promise<JobResult>;
}

/**
 * The daily housekeeping jobs (database-design.md §6), run once a day by the Cron Trigger so
 * that Neon can scale to zero the rest of the time.
 */
export const DAILY_JOBS: DailyJob[] = [
  { name: "otp.purge", run: async (db) => ({ deleted: await purgeExpiredChallenges(db) }) },
  { name: "ratelimit.purge", run: async (db) => ({ deleted: await purgeExpiredRateLimits(db) }) },
  { name: "sms.sweep", run: async (db, ctx) => sweepPendingSms(db, ctx.jobs) },
  { name: "sms.purge", run: async (db) => ({ deleted: await purgeOldSms(db) }) },
  {
    // Skipped where Mobile Sasa isn't configured (local runs, CI's smoke test). A missing token
    // in staging or production still surfaces: the first SMS send fails and is reported.
    name: "sms.balance",
    run: async (db, ctx): Promise<JobResult> =>
      isSmsConfigured(ctx.env)
        ? checkSmsBalance(db, smsProviderFromEnv(ctx.env))
        : { skipped: "sms_not_configured" },
  },
  { name: "session.purge", run: (db) => purgeExpiredStaffRows(db) },
  { name: "retention.redact", run: async (db) => redaction(await redactExpiredRegistrations(db)) },
  {
    name: "retention.redact_members",
    run: async (db) => redaction(await redactClosedMembers(db)),
  },
  {
    // D51–D53 (#121): a week after an election's final result, who voted and the counts per
    // candidate; two weeks after, the nominations. Held while a complaint is open. An official
    // election's tie keeps its records past the week until the re-run's result: raised every day
    // until then, as the privacy notice promises the week.
    name: "elections.remove_records",
    run: async (db): Promise<JobResult> => {
      const { firstFailure, ...counts } = await removeDueElectionRecords(db);
      return {
        ...counts,
        ...(counts.awaitingRerun > 0 ? { attention: counts.awaitingRerun } : {}),
        ...(firstFailure ? { firstFailure } : {}),
      };
    },
  },
];

/** A redaction's counts, with the first failure's code only when there was one. */
function redaction({ redacted, failed, firstFailure }: RedactionResult): JobResult {
  return firstFailure ? { redacted, failed, firstFailure } : { redacted, failed };
}

export interface RunDeps {
  /** Opens a database handle. Each job gets its own, closed when the job ends. */
  openDb: () => DbHandle;
  log: Logger;
  /** Raises an `alert` line for the operator (reportError from the observability module, D69). */
  report: (error: unknown, tags: Record<string, string>) => void;
  ctx: JobContext;
}

/**
 * Runs every job in turn. A job that fails, or partly fails, is logged and raised as an alert,
 * and the rest still run. Returns the names of the jobs that failed.
 */
export async function runDailyJobs(jobs: DailyJob[], deps: RunDeps): Promise<string[]> {
  const failed: string[] = [];
  for (const job of jobs) {
    const started = Date.now();
    let handle: DbHandle | undefined;
    try {
      handle = deps.openDb();
      const result = await job.run(handle.db, deps.ctx);
      const ms = Date.now() - started;
      if (typeof result.failed === "number" && result.failed > 0) {
        failed.push(job.name);
        deps.log.warn("job.partly_failed", { job: job.name, ms, ...result });
        // An alert as well as the warning, so it shows with the other alerts (D69). A retention duty
        // that keeps failing raises one every night, so it stays in the logs until it is fixed.
        // The first failure's SQLSTATE rides on the error, where safeErrorFields keeps it as
        // `sqlState`: as a field, a code such as 23505 is a digit run the logger would scrub.
        const firstFailure = typeof result.firstFailure === "string" ? result.firstFailure : "";
        const isSqlState = /^[0-9A-Z]{5}$/.test(firstFailure);
        const partly = new SafeError("job_partly_failed", "A daily job partly failed");
        deps.report(isSqlState ? Object.assign(partly, { sqlState: firstFailure }) : partly, {
          job: job.name,
          ...(firstFailure && !isSqlState ? { firstFailure } : {}),
        });
      } else {
        deps.log.info("job.completed", { job: job.name, ms, ...result });
        if (typeof result.attention === "number" && result.attention > 0) {
          const attention = new SafeError("job_needs_attention", "A daily job needs attention");
          deps.report(attention, { job: job.name });
        }
      }
    } catch (error) {
      failed.push(job.name);
      deps.log.error("job.failed", error, { job: job.name, ms: Date.now() - started });
      deps.report(error, { job: job.name });
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return failed;
}
