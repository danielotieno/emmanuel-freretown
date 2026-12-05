import { describe, expect, it } from "vitest";
import { isCalendarDay } from "./safeguards";

describe("isCalendarDay: the date a list was signed (D62)", () => {
  it("takes a real day", () => {
    expect(isCalendarDay("2026-12-05")).toBe(true);
    expect(isCalendarDay("2028-02-29")).toBe(true);
  });

  it("refuses a day that doesn't exist, though Date.parse takes it", () => {
    expect(Number.isNaN(Date.parse("2026-11-31T00:00:00Z"))).toBe(false);
    expect(isCalendarDay("2026-11-31")).toBe(false);
    expect(isCalendarDay("2027-02-29")).toBe(false);
  });

  it("refuses anything that isn't YYYY-MM-DD", () => {
    for (const value of ["", "2026-12-5", "05/12/2026", "2026-12-05T00:00", "2026-13-01"]) {
      expect(isCalendarDay(value)).toBe(false);
    }
  });
});
