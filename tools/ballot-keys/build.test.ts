import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildBallotTool } from "./build";

// ADR 0004 §3, #227: the committed tool is exactly what the build makes from the elections
// module's own code, and its Content-Security-Policy lets nothing but its own script and style run.

const committed = readFileSync("tools/ballot-keys/index.html", "utf8");
const sha256 = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

describe("tools/ballot-keys/index.html", () => {
  it("is what build.ts makes from the module's code (run pnpm tool:ballot-keys)", () => {
    expect(committed).toBe(buildBallotTool());
  });

  it("allows only its own script and style, by hash, and nothing else", () => {
    const csp = committed.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)![1]!;
    const script = committed.match(/<script>([\s\S]*)<\/script>/)![1]!;
    const style = committed.match(/<style>([\s\S]*)<\/style>/)![1]!;
    expect(csp.split("; ")).toEqual([
      "default-src 'none'",
      `script-src ${sha256(script)}`,
      `style-src ${sha256(style)}`,
      "base-uri 'none'",
      "form-action 'none'",
    ]);
    // One script, one style, no inline handlers or style attributes the hashes don't cover.
    expect(committed.match(/<script/g)).toHaveLength(1);
    expect(committed.match(/<style/g)).toHaveLength(1);
    expect(committed).not.toMatch(/\son[a-z]+=|\sstyle=/);
  });

  it("inlines the module's HPKE and ballot code, and nothing that reaches the network", () => {
    const script = committed.match(/<script>([\s\S]*)<\/script>/)![1]!;
    for (const file of ["hpke", "online-ballot", "ballot-export", "ballot-keys"]) {
      expect(script).toContain(`modules["${file}"] = (() => {`);
    }
    expect(script).toContain("function sealBase(");
    expect(script).not.toMatch(
      /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|import\(/,
    );
  });
});
