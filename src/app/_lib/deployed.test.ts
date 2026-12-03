import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ENVIRONMENT_VAR, isDeployed } from "./deployed";

/** wrangler.jsonc; TypeScript's parser reads its comments and trailing commas. */
function wranglerConfig() {
  const path = fileURLToPath(new URL("../../../wrangler.jsonc", import.meta.url));
  return ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8")).config as {
    vars: Record<string, unknown>;
    env: Record<string, { vars: Record<string, unknown> }>;
  };
}

describe("isDeployed (D69)", () => {
  it("is true only in staging and production", () => {
    expect(isDeployed({ [ENVIRONMENT_VAR]: "staging" })).toBe(true);
    expect(isDeployed({ [ENVIRONMENT_VAR]: "production" })).toBe(true);
    expect(isDeployed({ [ENVIRONMENT_VAR]: "local" })).toBe(false);
    expect(isDeployed({})).toBe(false);
  });

  // A var renamed in one place only would turn off test mode's, Turnstile's and Access's guards.
  it("matches the var wrangler.jsonc sets in every environment", () => {
    const config = wranglerConfig();
    expect(config.vars[ENVIRONMENT_VAR]).toBe("local");
    expect(Object.keys(config.env).sort()).toEqual(["production", "staging"]);
    for (const [name, environment] of Object.entries(config.env)) {
      expect(environment.vars[ENVIRONMENT_VAR]).toBe(name);
      expect(isDeployed(environment.vars)).toBe(true);
    }
    expect(isDeployed(config.vars)).toBe(false);
  });
});
