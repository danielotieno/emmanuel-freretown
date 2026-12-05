import { describe, expect, it } from "vitest";
import type { Database, DbHandle } from "../db";
import { createLogger, safeErrorFields, type LogRecord } from "../modules/observability";
import { DAILY_JOBS, runDailyJobs, type DailyJob, type JobResult, type RunDeps } from "./daily";

function harness() {
  const lines: LogRecord[] = [];
  const reported: unknown[] = [];
  const handles: { closed: boolean }[] = [];
  const openDb = (): DbHandle => {
    const h = { closed: false };
    handles.push(h);
    return {
      db: {} as Database,
      close: async () => {
        h.closed = true;
      },
    };
  };
  const deps: RunDeps = {
    openDb,
    log: createLogger({ sink: (r) => lines.push(r) }),
    report: (error: unknown) => void reported.push(error),
    ctx: { env: {}, jobs: { send: async () => undefined, sendBatch: async () => undefined } },
  };
  return { deps, lines, reported, handles };
}

const ok = (name: string, result: JobResult = { deleted: 2 }): DailyJob => ({
  name,
  run: async () => result,
});

describe("runDailyJobs", () => {
  it("runs every job with its own database handle, closing each", async () => {
    const { deps, lines, handles } = harness();
    const failed = await runDailyJobs([ok("a.one"), ok("b.two")], deps);
    expect(failed).toEqual([]);
    expect(handles).toEqual([{ closed: true }, { closed: true }]);
    expect(lines.map((l) => [l.event, l.job, l.deleted])).toEqual([
      ["job.completed", "a.one", 2],
      ["job.completed", "b.two", 2],
    ]);
  });

  it("keeps going after a job throws, logs it safely, reports it and still closes its handle", async () => {
    const { deps, lines, reported, handles } = harness();
    const boom: DailyJob = {
      name: "a.boom",
      run: async () => {
        throw new Error("params: Wanjiku Testperson,+254712345678");
      },
    };
    const failed = await runDailyJobs([boom, ok("b.two")], deps);
    expect(failed).toEqual(["a.boom"]);
    expect(reported).toHaveLength(1);
    expect(handles.every((h) => h.closed)).toBe(true);
    expect(lines[0]).toMatchObject({ level: "error", event: "job.failed", job: "a.boom" });
    expect(lines[1]).toMatchObject({ event: "job.completed", job: "b.two" });
    expect(JSON.stringify(lines)).not.toMatch(/Wanjiku|712345678/);
  });

  it("raises an alert, without failing the job, when it reports something needing attention", async () => {
    const { deps, lines } = harness();
    const reports: { error: unknown; tags: Record<string, string> }[] = [];
    deps.report = (error, tags) => void reports.push({ error, tags });
    const failed = await runDailyJobs(
      [ok("e.remove", { records: 0, awaitingRerun: 1, attention: 1, failed: 0 })],
      deps,
    );
    expect(failed).toEqual([]);
    expect(lines[0]).toMatchObject({ level: "info", event: "job.completed", attention: 1 });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.tags).toEqual({ job: "e.remove" });
    expect(safeErrorFields(reports[0]!.error)).toMatchObject({ errorCode: "job_needs_attention" });
  });

  it("counts a job that reports failures as failed, and raises an alert", async () => {
    const { deps, lines, reported } = harness();
    const tags: Record<string, string>[] = [];
    const errors: unknown[] = [];
    deps.report = (error, t) => {
      errors.push(error);
      tags.push(t);
    };
    const result = { redacted: 3, failed: 1, firstFailure: "23505" };
    const failed = await runDailyJobs([ok("r.redact", result)], deps);
    expect(failed).toEqual(["r.redact"]);
    expect(lines[0]).toMatchObject({
      level: "warn",
      event: "job.partly_failed",
      failed: 1,
    });
    // On the error, so the alert keeps it: as a field the logger would scrub the digits.
    expect(tags).toEqual([{ job: "r.redact" }]);
    expect(safeErrorFields(errors[0])).toMatchObject({
      errorCode: "job_partly_failed",
      sqlState: "23505",
    });
    expect(reported).toHaveLength(0);
  });

  it("treats a database that can't be opened as that job's failure", async () => {
    const { deps } = harness();
    deps.openDb = () => {
      throw new Error("no Hyperdrive");
    };
    expect(await runDailyJobs([ok("a.one")], deps)).toEqual(["a.one"]);
  });
});

describe("DAILY_JOBS", () => {
  it("skips the SMS balance check where Mobile Sasa isn't configured (CI's smoke test)", async () => {
    const job = DAILY_JOBS.find((j) => j.name === "sms.balance")!;
    const ctx = {
      env: {},
      jobs: { send: async () => undefined, sendBatch: async () => undefined },
    };
    expect(await job.run({} as Database, ctx)).toEqual({ skipped: "sms_not_configured" });
  });
});
