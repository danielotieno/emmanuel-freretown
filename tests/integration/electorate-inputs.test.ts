import { sql, type SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Transaction } from "../../src/db";
import { GLOBAL } from "../../src/modules/access";
import { advanceElection, createElection, type ElectionActor } from "../../src/modules/elections";
import {
  createMember,
  editMemberDetails,
  importMembers,
  previewImport,
  transferMemberHbc,
} from "../../src/modules/membership";
import { RATE_LIMIT_SECRET } from "./env";
import { connectTestDrizzle, PG, rolledBack } from "./db";
import { recordTestListCheck } from "./list-check";
import { asApp, asOwner } from "./staff";

// The electorate's inputs (#219, database-design.md §4) against real Postgres, as app_runtime:
// the application can't backdate a member's approval (D22) or a membership period (D54), or
// change a closed period, while the paths that legitimately write them still work. Every
// person is synthetic; FWO numbers and phones start 219 so they can't meet another test file's.
//
// A test runs in one transaction, so `now()` is the same instant throughout it.

const db = connectTestDrizzle();
const ADMIN = { type: "STAFF", userId: "test-admin-219" } as const;
const COMMITTEE: ElectionActor = {
  userId: "test-committee-219",
  grants: [{ role: "ELECTION_COMMITTEE_MEMBER", scope: GLOBAL }],
};

/** The SQLSTATE of a statement run in a savepoint, or null if it succeeded. */
async function sqlState(tx: Transaction, statement: SQL): Promise<string | null> {
  try {
    await tx.transaction((savepoint) => savepoint.execute(statement));
    return null;
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    return (error as { code?: string }).code ?? cause?.code ?? "unknown";
  }
}

async function idOf(tx: Transaction, table: "hbc" | "department", name: string) {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id FROM ${sql.identifier(table)} WHERE name = ${name}`,
  );
  return rows[0]!.id;
}

let counter = 0;

/**
 * As the owner, which may backdate: a member approved three days ago, in Judea until yesterday
 * and Samaria since, in English Choir until yesterday and declared in KAYO since three days ago.
 */
async function aMember(tx: Transaction) {
  counter++;
  const fwo = `219${String(counter).padStart(3, "0")}`;
  const phone = `+254700219${String(counter).padStart(3, "0")}`;
  return asOwner(tx, async () => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
      VALUES (${fwo}, 'Test Member', ${phone}, 'en', now() - interval '3 days')
      RETURNING id`);
    const id = rows[0]!.id;
    await tx.execute(sql`
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from, valid_to) VALUES
        (${id}, ${await idOf(tx, "hbc", "Judea")}, now() - interval '3 days', now() - interval '1 day'),
        (${id}, ${await idOf(tx, "hbc", "Samaria")}, now() - interval '1 day', NULL)`);
    await tx.execute(sql`
      INSERT INTO department_membership (member_id, department_id, state, valid_from, valid_to)
      VALUES
        (${id}, ${await idOf(tx, "department", "English Choir")}, 'DECLARED',
         now() - interval '3 days', now() - interval '1 day'),
        (${id}, ${await idOf(tx, "department", "KAYO")}, 'DECLARED', now() - interval '3 days', NULL)`);
    return id;
  });
}

const open = sql`valid_to IS NULL`;
const closed = sql`valid_to IS NOT NULL`;

describe("member.created_at (D22)", () => {
  it("can't be chosen by app_runtime: an insert is dated by the database clock", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      for (const createdAt of [sql`now() - interval '1 day'`, sql`now() + interval '1 day'`]) {
        expect(
          await sqlState(
            tx,
            sql`INSERT INTO member (fwo_number, full_name, language, created_at)
                VALUES ('219900', 'Test Member', 'en', ${createdAt})`,
          ),
        ).toBe(PG.checkViolation);
      }
      // Drizzle sends DEFAULT for created_at, which is the insert's now().
      expect(
        await sqlState(
          tx,
          sql`INSERT INTO member (fwo_number, full_name, language, created_at)
              VALUES ('219900', 'Test Member', 'en', DEFAULT)`,
        ),
      ).toBeNull();
    });
  });

  it("can't be updated by app_runtime", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      expect(
        await sqlState(
          tx,
          sql`UPDATE member SET created_at = now() - interval '1 year' WHERE id = ${memberId}`,
        ),
      ).toBe(PG.insufficientPrivilege);
    });
  });
});

describe("HBC periods (D54)", () => {
  it("start now and open: app_runtime can't insert a backdated, future or closed period", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      const zion = await idOf(tx, "hbc", "Zion Freretown");
      // The member's open period would overlap: close it first, as a transfer does.
      await tx.execute(
        sql`UPDATE member_hbc_assignment SET valid_to = now() WHERE member_id = ${memberId} AND ${open}`,
      );
      for (const [from, to] of [
        [sql`now() - interval '1 hour'`, sql`NULL`],
        [sql`now() + interval '1 hour'`, sql`NULL`],
        [sql`now()`, sql`now() + interval '1 hour'`],
      ]) {
        expect(
          await sqlState(
            tx,
            sql`INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from, valid_to)
                VALUES (${memberId}, ${zion}, ${from}, ${to})`,
          ),
        ).toBe(PG.checkViolation);
      }
      expect(
        await sqlState(
          tx,
          sql`INSERT INTO member_hbc_assignment (member_id, hbc_id) VALUES (${memberId}, ${zion})`,
        ),
      ).toBeNull();
    });
  });

  it("close once, now: app_runtime can't backdate an end, reopen or change a closed period", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      const period = (which: SQL) => sql`member_id = ${memberId} AND ${which}`;
      for (const statement of [
        sql`UPDATE member_hbc_assignment SET valid_to = now() - interval '1 hour' WHERE ${period(open)}`,
        sql`UPDATE member_hbc_assignment SET valid_to = now() + interval '1 hour' WHERE ${period(open)}`,
        sql`UPDATE member_hbc_assignment SET valid_to = NULL WHERE ${period(open)}`,
        sql`UPDATE member_hbc_assignment SET valid_to = NULL WHERE ${period(closed)}`,
        sql`UPDATE member_hbc_assignment SET valid_to = now() WHERE ${period(closed)}`,
      ]) {
        expect(await sqlState(tx, statement)).toBe(PG.checkViolation);
      }
      // Its member, HBC and start are not app_runtime's to change at all.
      for (const statement of [
        sql`UPDATE member_hbc_assignment SET valid_from = now() - interval '1 year' WHERE ${period(open)}`,
        sql`UPDATE member_hbc_assignment SET hbc_id = (SELECT id FROM hbc WHERE name = 'Judea') WHERE ${period(open)}`,
        sql`UPDATE member_hbc_assignment SET member_id = member_id WHERE ${period(open)}`,
      ]) {
        expect(await sqlState(tx, statement)).toBe(PG.insufficientPrivilege);
      }
      expect(
        await sqlState(
          tx,
          sql`UPDATE member_hbc_assignment SET valid_to = now() WHERE ${period(open)}`,
        ),
      ).toBeNull();
    });
  });
});

describe("department periods (D54, D62)", () => {
  it("start now, open and declared: app_runtime can't insert a backdated or confirmed period", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      const choir = await idOf(tx, "department", "English Choir");
      for (const [from, to, state] of [
        [sql`now() - interval '1 hour'`, sql`NULL`, sql`'DECLARED', NULL, NULL`],
        [sql`now() + interval '1 hour'`, sql`NULL`, sql`'DECLARED', NULL, NULL`],
        [sql`now()`, sql`now() + interval '1 hour'`, sql`'DECLARED', NULL, NULL`],
        // A confirmation never starts a period (§7.6): it updates the declared one in place.
        [sql`now()`, sql`NULL`, sql`'CONFIRMED', 'test-committee-219', now()`],
      ]) {
        expect(
          await sqlState(
            tx,
            sql`INSERT INTO department_membership
                  (member_id, department_id, valid_from, valid_to, state, confirmed_by_user_id, confirmed_at)
                VALUES (${memberId}, ${choir}, ${from}, ${to}, ${state})`,
          ),
        ).toBe(PG.checkViolation);
      }
      expect(
        await sqlState(
          tx,
          sql`INSERT INTO department_membership (member_id, department_id, state)
              VALUES (${memberId}, ${choir}, 'DECLARED')`,
        ),
      ).toBeNull();
    });
  });

  it("close once, now, and confirm once, now, only while open", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      const period = (which: SQL) => sql`member_id = ${memberId} AND ${which}`;
      const confirm = (at: SQL) =>
        sql`state = 'CONFIRMED', confirmed_by_user_id = 'test-committee-219', confirmed_at = ${at}`;
      for (const statement of [
        sql`UPDATE department_membership SET valid_to = now() - interval '1 hour' WHERE ${period(open)}`,
        sql`UPDATE department_membership SET valid_to = now() + interval '1 hour' WHERE ${period(open)}`,
        sql`UPDATE department_membership SET valid_to = NULL WHERE ${period(closed)}`,
        sql`UPDATE department_membership SET valid_to = now() WHERE ${period(closed)}`,
        sql`UPDATE department_membership SET ${confirm(sql`now()`)} WHERE ${period(closed)}`,
        sql`UPDATE department_membership SET ${confirm(sql`now() - interval '1 day'`)} WHERE ${period(open)}`,
      ]) {
        expect(await sqlState(tx, statement)).toBe(PG.checkViolation);
      }
      for (const statement of [
        sql`UPDATE department_membership SET valid_from = now() - interval '1 year' WHERE ${period(open)}`,
        sql`UPDATE department_membership SET department_id = department_id WHERE ${period(open)}`,
        sql`UPDATE department_membership SET member_id = member_id WHERE ${period(open)}`,
      ]) {
        expect(await sqlState(tx, statement)).toBe(PG.insufficientPrivilege);
      }

      // The roster confirmation (#171): the declared period, in place, now, on the signed list
      // of KAYO's election recorded in the same transaction.
      const created = await createElection(tx, COMMITTEE, {
        roundId: null,
        title: "KAYO (test 219)",
        scope: { type: "DEPARTMENT", departmentId: await idOf(tx, "department", "KAYO") },
      });
      if (!created.ok) throw new Error(created.reason);
      const opened = await advanceElection(tx, COMMITTEE, {
        electionId: created.electionId,
        version: 0,
        to: "NOMINATIONS_OPEN",
      });
      expect(opened).toMatchObject({ ok: true });
      await recordTestListCheck(tx, created.electionId);
      expect(
        await sqlState(
          tx,
          sql`UPDATE department_membership
                 SET ${confirm(sql`now()`)}, confirmed_in_election_id = ${created.electionId}
               WHERE ${period(open)}`,
        ),
      ).toBeNull();
      // Once: not undone, not rewritten.
      for (const statement of [
        sql`UPDATE department_membership
               SET state = 'DECLARED', confirmed_by_user_id = NULL, confirmed_at = NULL
             WHERE ${period(open)}`,
        sql`UPDATE department_membership SET confirmed_by_user_id = 'test-other-219' WHERE ${period(open)}`,
        sql`UPDATE department_membership SET confirmed_at = now() - interval '1 hour' WHERE ${period(open)}`,
      ]) {
        expect(await sqlState(tx, statement)).toBe(PG.checkViolation);
      }
      // A confirmed period still closes, now.
      expect(
        await sqlState(
          tx,
          sql`UPDATE department_membership SET valid_to = now() WHERE ${period(open)}`,
        ),
      ).toBeNull();
      const { rows } = await tx.execute<{
        state: string;
        confirmed_now: boolean;
        closed_now: boolean;
      }>(sql`
        SELECT state, confirmed_at = now() AS confirmed_now, valid_to = now() AS closed_now
          FROM department_membership
         WHERE member_id = ${memberId} AND department_id = (SELECT id FROM department WHERE name = 'KAYO')`);
      expect(rows).toEqual([{ state: "CONFIRMED", confirmed_now: true, closed_now: true }]);
    });
  });
});

describe("the paths that write them still work as app_runtime", () => {
  it("approval: createMember dates the member and its periods now", async () => {
    await rolledBack(db, async (tx) => {
      const registrationId = await asOwner(tx, async () => {
        const { rows } = await tx.execute<{ id: string }>(sql`
          INSERT INTO registration (reference, channel, language)
          VALUES ('REG-CDEFG', 'SELF', 'en') RETURNING id`);
        return rows[0]!.id;
      });
      await asApp(tx);
      const result = await createMember(
        tx,
        {
          fwoNumber: "219800",
          fullName: "Test Approved Member",
          phoneE164: "+254700219800",
          language: "en",
          sourceRegistrationId: registrationId,
          hbcId: await idOf(tx, "hbc", "Judea"),
          departmentIds: [await idOf(tx, "department", "KAYO")],
        },
        ADMIN,
      );
      expect(result).toMatchObject({ ok: true });
      const memberId = (result as { memberId: string }).memberId;
      const { rows } = await tx.execute<{ now: boolean }>(sql`
        SELECT created_at = now() AS now FROM member WHERE id = ${memberId}
        UNION ALL
        SELECT valid_from = now() AND valid_to IS NULL FROM member_hbc_assignment
         WHERE member_id = ${memberId}
        UNION ALL
        SELECT valid_from = now() AND valid_to IS NULL AND state = 'DECLARED'
          FROM department_membership WHERE member_id = ${memberId}`);
      expect(rows).toEqual([{ now: true }, { now: true }, { now: true }]);
    });
  });

  it("the import (D47) dates the members and their periods now", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const text = [
        "fwo_number,full_name,phone,hbc,departments,language",
        "219701,Test Import One,0712 219 701,Judea,English Choir; KAYO,",
        "219702,Test Import Two,,Samaria,,sw",
      ].join("\n");
      const preview = await previewImport(tx, text);
      if (!preview.ok) throw new Error("test file invalid");
      const result = await importMembers(tx, {
        text,
        digest: preview.digest,
        expectedCount: preview.toImport,
        consentConfirmedOn: "2026-11-25",
        privacyNoticeVersion: "2026-11-26",
        actor: ADMIN,
      });
      expect(result).toMatchObject({ ok: true });
      const { rows } = await tx.execute<{
        members: number;
        periods: number;
        departments: number;
      }>(sql`
        SELECT
          (SELECT count(*)::int FROM member
            WHERE fwo_number IN ('219701', '219702') AND created_at = now()) AS members,
          (SELECT count(*)::int FROM member_hbc_assignment a JOIN member m ON m.id = a.member_id
            WHERE m.fwo_number IN ('219701', '219702')
              AND a.valid_from = now() AND a.valid_to IS NULL) AS periods,
          (SELECT count(*)::int FROM department_membership d JOIN member m ON m.id = d.member_id
            WHERE m.fwo_number = '219701' AND d.valid_from = now() AND d.state = 'DECLARED') AS departments`);
      expect(rows).toEqual([{ members: 2, periods: 2, departments: 2 }]);
    });
  });

  it("an HBC transfer closes the open period and starts the next at the same now()", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      const { rows: before } = await tx.execute<{ version: number }>(
        sql`SELECT version FROM member WHERE id = ${memberId}`,
      );
      const result = await transferMemberHbc(tx, {
        memberId,
        version: before[0]!.version,
        hbcId: await idOf(tx, "hbc", "Zion Freretown"),
        reason: "Moved house",
        actor: ADMIN,
      });
      expect(result).toMatchObject({ ok: true });
      const { rows } = await tx.execute<{
        hbc: string;
        starts_now: boolean;
        ends_now: boolean | null;
      }>(sql`
        SELECT h.name AS hbc, a.valid_from = now() AS starts_now, a.valid_to = now() AS ends_now
          FROM member_hbc_assignment a JOIN hbc h ON h.id = a.hbc_id
         WHERE a.member_id = ${memberId} ORDER BY a.valid_from`);
      expect(rows).toEqual([
        { hbc: "Judea", starts_now: false, ends_now: false },
        { hbc: "Samaria", starts_now: false, ends_now: true },
        { hbc: "Zion Freretown", starts_now: true, ends_now: null },
      ]);
    });
  });

  it("a member edit closes a removed department now and declares an added one now", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asApp(tx);
      const { rows: before } = await tx.execute<{ version: number }>(
        sql`SELECT version FROM member WHERE id = ${memberId}`,
      );
      const result = await editMemberDetails(tx, {
        rateLimitSecret: RATE_LIMIT_SECRET,
        memberId,
        version: before[0]!.version,
        fields: {
          fullName: "Test Member",
          noPersonalPhone: false,
          phone: `0700${String(219000 + counter).slice(-6)}`,
          language: "en",
          departmentIds: [await idOf(tx, "department", "English Choir")],
        },
        reason: "Changed choir",
        actor: ADMIN,
      });
      expect(result).toMatchObject({ ok: true });
      const { rows } = await tx.execute<{
        name: string;
        starts_now: boolean;
        ends_now: boolean | null;
      }>(sql`
        SELECT d.name, m.valid_from = now() AS starts_now, m.valid_to = now() AS ends_now
          FROM department_membership m JOIN department d ON d.id = m.department_id
         WHERE m.member_id = ${memberId} ORDER BY d.name, m.valid_from`);
      expect(rows).toEqual([
        { name: "English Choir", starts_now: false, ends_now: false },
        { name: "English Choir", starts_now: true, ends_now: null },
        { name: "KAYO", starts_now: false, ends_now: true },
      ]);
    });
  });

  it("retention redaction removes a former member's department periods (owner function)", async () => {
    await rolledBack(db, async (tx) => {
      const memberId = await aMember(tx);
      await asOwner(tx, async () => {
        await tx.execute(sql`
          UPDATE member SET status = 'DECEASED', status_reason = 'Synthetic reason'
           WHERE id = ${memberId}`);
        await tx.execute(sql`
          INSERT INTO audit_entry (actor_type, actor_id, action, entity_type, entity_id, after, at)
          VALUES ('STAFF', 'test-admin-219', 'member.change_status', 'member', ${memberId},
                  '{"status": "DECEASED"}', now() - interval '2 years')`);
      });
      await asApp(tx);
      await tx.execute(sql`SELECT public.redact_closed_member(${memberId})`);
      const { rows } = await tx.execute<{ departments: number; hbc_periods: number }>(sql`
        SELECT (SELECT count(*)::int FROM department_membership WHERE member_id = ${memberId}) AS departments,
               (SELECT count(*)::int FROM member_hbc_assignment WHERE member_id = ${memberId}) AS hbc_periods`);
      expect(rows).toEqual([{ departments: 0, hbc_periods: 2 }]);
    });
  });
});
