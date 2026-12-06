import { describe, expect, it } from "vitest";
import { headerPillHref } from "./header-pill";

describe("headerPillHref (D79)", () => {
  it("leads to the ballot while online voting is open", () => {
    expect(headerPillHref("open")).toBe("/vote");
  });

  it.each(["coming", "none"] as const)("stays Register while voting is %s", (state) => {
    expect(headerPillHref(state)).toBe("/registration");
  });
});
