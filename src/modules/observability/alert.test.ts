import { afterEach, describe, expect, it, vi } from "vitest";
import { reportError } from "./alert";
import { SafeError } from "./errors";
import type { LogRecord } from "./logger";

const PHONE = "+254712345678";

afterEach(() => vi.restoreAllMocks());

function capture(): LogRecord[] {
  const lines: LogRecord[] = [];
  vi.spyOn(console, "error").mockImplementation((record: LogRecord) => void lines.push(record));
  return lines;
}

describe("reportError (D69)", () => {
  it("writes one error-level `alert` line with the error's code and the given fields", () => {
    const lines = capture();
    reportError(new SafeError("sms_cap_reached", "Daily SMS cap reached; sending paused"), {
      sent: 1000,
      cap: 1000,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "error",
      event: "alert",
      errorCode: "sms_cap_reached",
      sent: 1000,
      cap: 1000,
    });
  });

  it("stays an error-level alert whatever fields the caller passes", () => {
    const lines = capture();
    reportError(new Error("boom"), { level: "info", event: "job.completed" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "error", event: "alert" });
  });

  it("never writes an ordinary error's message, which may carry personal data", () => {
    const lines = capture();
    reportError(new Error(`Failed query: insert ...\nparams: Test Member,${PHONE}`), {
      job: "sms.dispatch",
    });
    expect(lines[0]).toMatchObject({ event: "alert", errorName: "Error", job: "sms.dispatch" });
    expect(JSON.stringify(lines)).not.toMatch(/Test Member|712345678/);
  });
});
