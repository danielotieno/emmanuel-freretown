import { describe, expect, it } from "vitest";
import { messageFor } from "./message-for";

const MESSAGES = { approved: "Approved.", rejected: "Rejected." };

describe("messageFor (#149)", () => {
  it("finds the message for a known code", () => {
    expect(messageFor(MESSAGES, "approved")).toBe("Approved.");
  });

  it("finds nothing for an unknown, empty or missing code", () => {
    expect(messageFor(MESSAGES, "deleted")).toBeUndefined();
    expect(messageFor(MESSAGES, "")).toBeUndefined();
    expect(messageFor(MESSAGES, undefined)).toBeUndefined();
  });

  it("finds nothing inherited: a crafted link can't put a function into the page", () => {
    for (const code of [
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "__proto__",
      "__defineGetter__",
    ]) {
      expect(messageFor(MESSAGES, code)).toBeUndefined();
    }
  });

  it("finds nothing for a repeated parameter (an array)", () => {
    expect(messageFor(MESSAGES, ["approved", "rejected"])).toBeUndefined();
  });
});
