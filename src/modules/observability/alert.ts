import { createLogger, type LogFields } from "./logger";

/**
 * Something an operator must look at: a failed job, the daily SMS cap, a low SMS balance, an
 * SMS account problem, an unhandled request error. There is no alerting service (D69): it is
 * one error-level log line with the event `alert`, in Workers Logs like every other line. Filter
 * on `event = "alert"` to see them all (docs/operations/observability.md).
 *
 * The error is reduced to its safe fields, as by any logger (its message never leaves, unless it
 * is a SafeError's), and `fields` go through the logger's scrubbing. Fields must not carry
 * personal data: ids, counts, codes and job names only.
 */
export function reportError(error: unknown, fields: LogFields = {}): void {
  createLogger().error("alert", error, fields);
}
