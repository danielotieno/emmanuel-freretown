import { describe, expect, it } from "vitest";
import { compare, rowCounts, schemaSnapshot } from "../../scripts/db-drift";
import { connectTestDb } from "./db";

// The weekly drift check (issue #8). Each test runs in a transaction that is rolled back, so the
// deliberate drift below never outlives the test.

const db = connectTestDb();

describe("schemaSnapshot", () => {
  it("covers what the ORM cannot see: checks, grants, functions and migrations", async () => {
    const lines = await schemaSnapshot(db);
    expect(lines.some((l) => l.startsWith("constraint ") && l.includes("CHECK"))).toBe(true);
    expect(lines.some((l) => l.startsWith("grant ") && l.includes("app_runtime"))).toBe(true);
    expect(lines.some((l) => l.startsWith("function redact_expired_registration("))).toBe(true);
    expect(lines.some((l) => l.startsWith("migration 1 "))).toBe(true);
  });

  it("leaves out functions installed by an extension", async () => {
    const lines = await schemaSnapshot(db);
    expect(lines).toContain("extension btree_gist");
    expect(lines.filter((l) => /^function gbt_/.test(l))).toEqual([]);
  });

  it("is identical when nothing has changed", async () => {
    expect(compare(await schemaSnapshot(db), await schemaSnapshot(db))).toEqual({
      missing: [],
      unexpected: [],
    });
  });

  it("detects a dropped CHECK constraint", async () => {
    const before = await schemaSnapshot(db);
    const { rows } = await db.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint
        WHERE conrelid = 'member'::regclass AND contype = 'c' LIMIT 1`,
    );
    await db.query(`ALTER TABLE member DROP CONSTRAINT ${rows[0]!.name}`);
    const drift = compare(before, await schemaSnapshot(db));
    expect(drift.missing.some((l) => l.includes(rows[0]!.name))).toBe(true);
  });

  it("detects a privilege granted outside the migrations", async () => {
    const before = await schemaSnapshot(db);
    await db.query("GRANT DELETE ON audit_entry TO app_runtime");
    const drift = compare(before, await schemaSnapshot(db));
    expect(drift.unexpected).toContain("grant audit_entry app_runtime DELETE");
  });

  // ADR 0004 §6 (#36): ways to copy or watch ballots, in this schema or a new one.
  it("detects a new schema, and a rewrite rule in it", async () => {
    const before = await schemaSnapshot(db);
    await db.query("CREATE SCHEMA drift_probe");
    await db.query("CREATE TABLE drift_probe.copied (ciphertext bytea)");
    await db.query(
      `CREATE RULE copy_ballot AS ON INSERT TO ballot_cast
         DO ALSO INSERT INTO drift_probe.copied VALUES (NEW.ciphertext)`,
    );
    const drift = compare(before, await schemaSnapshot(db));
    expect(drift.unexpected).toContain("schema drift_probe");
    expect(drift.unexpected.some((l) => l.startsWith("rule public.ballot_cast copy_ballot "))).toBe(
      true,
    );
  });

  it("detects a publication", async () => {
    const before = await schemaSnapshot(db);
    await db.query("CREATE PUBLICATION drift_probe FOR TABLE ballot_cast");
    const drift = compare(before, await schemaSnapshot(db));
    expect(drift.unexpected.some((l) => l.startsWith("publication drift_probe "))).toBe(true);
    expect(drift.unexpected).toContain("publication-table drift_probe public.ballot_cast");
  });

  it("lists event triggers", async () => {
    const lines = await schemaSnapshot(db);
    // Creating one needs a superuser, which the test database may not have: the query runs, and
    // the migrations create none.
    expect(lines.filter((l) => l.startsWith("event-trigger "))).toEqual([]);
  });
});

describe("rowCounts", () => {
  it("reports a number per table and nothing else", async () => {
    const lines = await rowCounts(db);
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) expect(line).toMatch(/^rows [a-z_"]+ \d+$/);
  });
});
