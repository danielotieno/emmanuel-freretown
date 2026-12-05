import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("election safeguard server actions (CLAUDE.md rules 1 and 2, #139)", () => {
  // Called directly, a server action skips the page: it must check the session and role first.
  // The elections module then allows the work to Election Committee Members only (D62), tested
  // against real Postgres (tests/integration/election-safeguards.test.ts).
  const source = readFileSync(new URL("./safeguard-actions.ts", import.meta.url), "utf8");
  const exported = [...source.matchAll(/^export async function (\w+)\([^)]*\)[^{]*\{\n\s*(.*)/gm)];

  it("exports the one action, and no other function the check could miss", () => {
    expect(exported.map((a) => a[1])).toEqual(["recordListCheckAction"]);
    expect(source.match(/^export (async function|const|function)/gm)).toHaveLength(1);
  });

  it("checks the session and role first", () => {
    for (const action of exported) {
      expect(action[2], action[1]).toBe("const { actor } = await electionsStaff();");
    }
  });

  it("logs outcomes and counts, never the signer's name (rule 2)", () => {
    for (const call of source.matchAll(/\.info\("[\w.]+",([^;]*)\);/g)) {
      expect(call[1]).not.toMatch(/signer|name|memberId/i);
    }
  });

  it("puts only the election's id and a code in a URL (rule 2)", () => {
    for (const call of source.matchAll(/redirect\(([^;]*)\);/g)) {
      expect(call[1]).not.toMatch(/signer|name|removed/i);
    }
  });
});
