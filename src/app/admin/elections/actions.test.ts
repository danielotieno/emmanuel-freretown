import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("elections server actions (CLAUDE.md rules 1 and 2, #204)", () => {
  // Called directly, a server action skips the page: it must check the session and role before
  // anything else. What each role may then do is the elections module's to decide, tested
  // against real Postgres (tests/integration/elections.test.ts) and in Playwright
  // (tests/e2e/elections.spec.ts).
  const source = readFileSync(new URL("./actions.ts", import.meta.url), "utf8");
  const exported = [...source.matchAll(/^export async function (\w+)\([^)]*\)[^{]*\{\n\s*(.*)/gm)];

  it("exports the twelve actions, and no other function the check could miss", () => {
    expect(exported.map((a) => a[1])).toEqual([
      "createRoundAction",
      "createElectionAction",
      "updateDetailsAction",
      "advanceAction",
      "acceptAction",
      "withdrawAction",
      "complaintAction",
      "rerunAction",
      "findMembersAction",
      "nominateAction",
      "setKeyAction",
      "confirmKeyAction",
    ]);
    expect(source.match(/^export (async function|const|function)/gm)).toHaveLength(12);
  });

  it("checks for an Election Committee Member or Super Administrator first in each", () => {
    for (const action of exported) {
      expect(action[2], action[1]).toBe("const { actor } = await electionsStaff();");
    }
    const actor = readFileSync(new URL("./actor.ts", import.meta.url), "utf8");
    expect(actor).toContain('requireStaff(["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"])');
  });

  it("refuses the key to anyone but the committee before reading it (ADR 0004 §5)", () => {
    const body = source.slice(source.indexOf("export async function setKeyAction"));
    const check = body.indexOf('mayDo(actor.grants, "keysAndBallots")');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf("readPublicKey("));
  });

  it("logs outcomes and counts, never search terms, names or the key (rule 2)", () => {
    // The fields after each event's name.
    for (const call of source.matchAll(/\.info\("[\w.]+",([^;]*)\);/g)) {
      expect(call[1]).not.toMatch(/query|title|name|fingerprint|publicKey|memberId/i);
    }
  });

  it("puts only ids and codes in a URL (rule 2)", () => {
    for (const call of source.matchAll(/redirect\(([^;]*)\);/g)) {
      expect(call[1]).not.toMatch(/title|query|name|position\b/i);
    }
  });
});
