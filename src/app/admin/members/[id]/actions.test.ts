import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("member record server actions (CLAUDE.md rule 1, NFR-8)", () => {
  // Called directly, a server action skips the page: it must check the role before anything
  // else. The check itself is tested against real Postgres (tests/integration/staff-auth.test.ts)
  // and in Playwright (tests/e2e/members.spec.ts).
  const source = readFileSync(new URL("./actions.ts", import.meta.url), "utf8");
  const exported = [...source.matchAll(/^export async function (\w+)\([^)]*\)[^{]*\{\n\s*(.*)/gm)];

  it("exports the six actions, and no other function the check could miss", () => {
    expect(exported.map((a) => a[1])).toEqual([
      "editDetailsAction",
      "transferHbcAction",
      "changeStatusAction",
      "approvePhoneChangeAction",
      "rejectPhoneChangeAction",
      "withdrawPhoneChangeAction",
    ]);
    expect(source.match(/^export (async function|const|function)/gm)).toHaveLength(6);
  });

  it("checks for a Membership Administrator first in each (FR-6; D58 for a held phone change)", () => {
    for (const action of exported) {
      expect(action[2], action[1]).toMatch(/requireStaff\("MEMBERSHIP_ADMIN"\);$/);
    }
  });

  it("logs outcomes, never a phone number or name (rule 2)", () => {
    for (const call of source.matchAll(/\.info\("[\w.]+",([^;]*)\);/g)) {
      expect(call[1]).not.toMatch(/phoneE164|fullName|reason:\s*reason|memberId/i);
    }
  });
});
