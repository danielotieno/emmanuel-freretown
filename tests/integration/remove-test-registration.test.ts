import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  describeRegistration,
  removeTestRegistration,
} from "../../scripts/remove-test-registration";
import { schema, type Transaction } from "../../src/db";
import {
  approveRegistration,
  checkAssistedRegistration,
  submitAssistedRegistration,
} from "../../src/modules/registration";
import { rolledBack } from "./db";
import { RATE_LIMIT_SECRET, testDatabaseUrl } from "./env";
import { asApp, asOwner } from "./staff";

// The script that removes a test registration (`pnpm testing:remove-registration`), against real
// Postgres: the registration is made and approved as the application would, then removed as the
// owner, on the same connection, inside a transaction that is rolled back. Synthetic people only.

const client = new Client({ connectionString: testDatabaseUrl() });
const db = drizzle(client, { schema });
beforeAll(() => client.connect());
afterAll(() => client.end());

const ADMIN = { type: "STAFF", userId: "test-admin-removal" } as const;
const PHONE = "+254700079001";
const FWO = "790001";

async function idOf(tx: Transaction, table: "hbc" | "department", name: string) {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id FROM ${sql.identifier(table)} WHERE name = ${name}`,
  );
  return rows[0]!.id;
}

/** A SUBMITTED assisted registration; returns its id, version and reference. */
async function registered(tx: Transaction) {
  const checked = checkAssistedRegistration({
    fullName: "Test Removal Person",
    isNewMember: false,
    fwoNumber: FWO,
    noPersonalPhone: false,
    phone: PHONE,
    hbcId: await idOf(tx, "hbc", "Judea"),
    departmentIds: [await idOf(tx, "department", "English Choir")],
    verification: "IN_PERSON",
    eventLabel: "Judea HBC AGM, 17 Jan 2027",
    adultDeclared: true,
    privacyAcknowledged: true,
    transferConsent: true,
    readBackConfirmed: true,
  });
  if (!checked.ok) throw new Error(`test fields invalid: ${JSON.stringify(checked.errors)}`);
  const result = await submitAssistedRegistration(
    tx,
    {
      submissionId: randomUUID(),
      registration: checked.value,
      officer: { type: "STAFF", userId: "test-officer-removal" },
      language: "en",
    },
    "test-otp-secret-0123456789abcdef",
  );
  if (!result.ok) throw new Error("test registration refused");
  const { rows } = await tx.execute<{ version: number; reference: string }>(
    sql`SELECT version, reference FROM registration WHERE id = ${result.registrationId}`,
  );
  return { registrationId: result.registrationId, ...rows[0]! };
}

/** How many rows anywhere still carry the test person's phone, FWO number or registration. */
async function traces(tx: Transaction, registrationId: string) {
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT (SELECT count(*) FROM registration WHERE id = ${registrationId})
         + (SELECT count(*) FROM registration_revision WHERE registration_id = ${registrationId})
         + (SELECT count(*) FROM registration_revision_department WHERE registration_id = ${registrationId})
         + (SELECT count(*) FROM registration_decision WHERE registration_id = ${registrationId})
         + (SELECT count(*) FROM verification_evidence WHERE registration_id = ${registrationId})
         + (SELECT count(*) FROM member WHERE fwo_number = ${FWO} OR phone_e164 = ${PHONE})
         + (SELECT count(*) FROM sms_outbox WHERE phone_e164 = ${PHONE})
         + (SELECT count(*) FROM phone_challenge WHERE phone_e164 = ${PHONE}) AS n`);
  return Number(rows[0]!.n);
}

describe("removing a test registration", () => {
  it("removes an approved registration and its member, and they can register again", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const reg = await registered(tx);
      expect(
        await approveRegistration(tx, { rateLimitSecret: RATE_LIMIT_SECRET, ...reg, actor: ADMIN }),
      ).toMatchObject({ ok: true });
      const { rows: before } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM member WHERE source_registration_id = ${reg.registrationId}`,
      );
      const memberId = before[0]!.id;
      // A tester who registered online also left a code challenge for their phone.
      await tx.execute(sql`
        INSERT INTO phone_challenge (phone_e164, purpose, code_hash, expires_at)
        VALUES (${PHONE}, 'REGISTRATION', 'test-hash', now() + interval '5 minutes')`);
      const { rows: challenges } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM phone_challenge WHERE phone_e164 = ${PHONE}`,
      );
      expect(challenges[0]!.n).toBe(1);
      expect(await asOwner(tx, () => describeRegistration(client, reg.reference))).toMatch(
        /^status APPROVED, registered at the desk, received \d{2} \w{3} \d{4}, a member was approved/,
      );
      expect(await traces(tx, reg.registrationId)).toBeGreaterThan(5);

      const removed = await asOwner(tx, () => removeTestRegistration(client, reg.reference));
      expect(removed).toEqual({ registrationId: reg.registrationId, member: true });
      expect(await traces(tx, reg.registrationId)).toBe(0);

      // The audit entries stay, without their values, and one records the removal.
      const { rows: audit } = await asOwner(tx, () =>
        tx.execute<{ action: string; blank: boolean; redacted: boolean }>(sql`
          SELECT action, (before IS NULL AND after IS NULL) AS blank,
                 redacted_at IS NOT NULL AS redacted
            FROM audit_entry
           WHERE entity_id IN (${reg.registrationId}, ${memberId}) ORDER BY id`),
      );
      const last = audit.at(-1)!;
      expect(last.action).toBe("registration.remove_test");
      expect(audit.length).toBeGreaterThan(2);
      for (const entry of audit.slice(0, -1))
        expect(entry).toMatchObject({ blank: true, redacted: true });

      // The same phone and FWO number register and are approved again.
      const again = await registered(tx);
      expect(
        await approveRegistration(tx, {
          rateLimitSecret: RATE_LIMIT_SECRET,
          ...again,
          actor: ADMIN,
        }),
      ).toMatchObject({ ok: true });
    });
  });

  it("removes a registration still waiting for review", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const reg = await registered(tx);
      const removed = await asOwner(tx, () => removeTestRegistration(client, reg.reference));
      expect(removed.member).toBe(false);
      expect(await traces(tx, reg.registrationId)).toBe(0);
    });
  });

  it("changes nothing for a reference that isn't one or that no registration has", async () => {
    await rolledBack(db, async () => {
      await expect(removeTestRegistration(client, "REG-22222")).rejects.toThrow(/No registration/);
      await expect(removeTestRegistration(client, "0700 000 000")).rejects.toThrow(/reference/);
      expect(await describeRegistration(client, "REG-22222")).toBeNull();
    });
  });

  it("is beyond the application's own database login", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const reg = await registered(tx);
      // As app_runtime (no asOwner): the first delete it may not make stops it.
      await expect(
        tx.transaction(() => removeTestRegistration(client, reg.reference)),
      ).rejects.toThrow(/permission denied/);
    });
  });
});
