import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { SafeDatabaseError, type Transaction } from "../../src/db";
import { GLOBAL, type StaffRole } from "../../src/modules/access";
import {
  advanceElection,
  createElection,
  getElection,
  getElectionList,
  getIntegrityReport,
  nairobiDay,
  recordListCheck,
  type ElectionActor,
} from "../../src/modules/elections";
import {
  approvePhoneChange,
  changeMemberStatus,
  editMemberDetails,
  getPendingPhoneChange,
  listPendingPhoneChanges,
  rejectPhoneChange,
  withdrawPhoneChange,
  type MemberDetailsFields,
} from "../../src/modules/membership";
import { connectTestDrizzle, PG, rolledBack } from "./db";
import { RATE_LIMIT_SECRET } from "./env";
import { asApp, asOwner } from "./staff";

// Election safeguards (#139, D58, D62, database-design.md §7.11) against real Postgres, as
// app_runtime. Every person is synthetic. FWO numbers start 139 and phones +2547013, so they
// can't meet another test file's.

const db = connectTestDrizzle();

const actorWith = (roles: StaffRole[], userId: string): ElectionActor => ({
  userId,
  grants: roles.map((role) => ({ role, scope: GLOBAL })),
});
const COMMITTEE = actorWith(["ELECTION_COMMITTEE_MEMBER"], "test-committee-139");
const SUPER = actorWith(["SUPER_ADMIN"], "test-super-139");
const ADMIN = { type: "STAFF", userId: "test-admin-139" } as const;
const SECOND = { type: "STAFF", userId: "test-second-139" } as const;

let counter = 0;

async function hbcId(tx: Transaction, name: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM hbc WHERE name = ${name}`);
  return rows[0]!.id;
}

/** An ACTIVE member of an HBC since yesterday: in an election whose nominations open now. */
async function aMember(
  tx: Transaction,
  name: string,
  options: { hbc?: string; phone?: boolean; registered?: boolean; imported?: boolean } = {},
) {
  counter++;
  const n = String(counter).padStart(4, "0");
  const phone = options.phone === false ? null : `+2547013${n}0`;
  const hbc = await hbcId(tx, options.hbc ?? "Jerusalem");
  return asOwner(tx, async () => {
    let registrationId: string | null = null;
    if (options.registered) {
      const reg = await tx.execute<{ id: string }>(sql`
        INSERT INTO registration (reference, channel, language)
        VALUES (${`REG-${"CDEFGHJKMN"[counter % 10]}${"PQRSTVWXYZ"[Math.floor(counter / 10) % 10]}${"2345"[counter % 4]}AB`}, 'SELF', 'en')
        RETURNING id`);
      registrationId = reg.rows[0]!.id;
      await tx.execute(sql`
        INSERT INTO registration_decision (registration_id, action, actor_user_id, at)
        VALUES (${registrationId}, 'APPROVE', ${ADMIN.userId}, now() - interval '2 days')`);
    }
    let importId: string | null = null;
    if (options.imported) {
      const imp = await tx.execute<{ id: string }>(sql`
        INSERT INTO member_import (imported_by_user_id, consent_confirmed_on,
                                   privacy_notice_version, rows_imported, rows_skipped)
        VALUES (${ADMIN.userId}, current_date, '2026-12-05', 1, 0) RETURNING id`);
      importId = imp.rows[0]!.id;
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at,
                          source_registration_id, import_id)
      VALUES (${`139${n}`}, ${name}, ${phone}, 'en', now() - interval '2 days',
              ${registrationId}, ${importId})
      RETURNING id`);
    const id = rows[0]!.id;
    await tx.execute(sql`
      INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
      VALUES (${id}, ${hbc}, now() - interval '2 days')`);
    return { id, phone };
  });
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}

async function versionOf(tx: Transaction, table: "election" | "member", id: string) {
  const { rows } = await tx.execute<{ version: number }>(
    sql`SELECT version FROM ${sql.identifier(table)} WHERE id = ${id}`,
  );
  return rows[0]!.version;
}

async function advance(tx: Transaction, electionId: string, to: string, actor = COMMITTEE) {
  return advanceElection(tx, actor, {
    electionId,
    version: await versionOf(tx, "election", electionId),
    to: to as never,
  });
}

/** A pilot election for an HBC (Jerusalem unless named), or the parish, with nominations open. */
async function nominationsOpen(tx: Transaction, scope: { hbc?: string; parish?: boolean } = {}) {
  const { electionId } = ok(
    await createElection(tx, COMMITTEE, {
      roundId: null,
      title: "Safeguards test 139",
      scope: scope.parish
        ? { type: "PARISH" }
        : { type: "HBC", hbcId: await hbcId(tx, scope.hbc ?? "Jerusalem") },
    }),
  );
  ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
  return electionId;
}

const details = (over: Partial<MemberDetailsFields> = {}): MemberDetailsFields => ({
  fullName: "Test Member",
  noPersonalPhone: false,
  phone: "",
  language: "en",
  departmentIds: [],
  ...over,
});

async function edit(tx: Transaction, memberId: string, fields: MemberDetailsFields, actor = ADMIN) {
  return editMemberDetails(tx, {
    memberId,
    version: await versionOf(tx, "member", memberId),
    fields,
    reason: "Synthetic reason",
    actor,
    rateLimitSecret: RATE_LIMIT_SECRET,
  });
}

async function phoneOf(tx: Transaction, memberId: string) {
  const { rows } = await tx.execute<{ phone_e164: string | null; full_name: string }>(
    sql`SELECT phone_e164, full_name FROM member WHERE id = ${memberId}`,
  );
  return rows[0]!;
}

async function outbox(tx: Transaction, smsId: string) {
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ phone_e164: string; template: string; params: unknown }>(
      sql`SELECT phone_e164, template, params FROM sms_outbox WHERE id = ${smsId}`,
    ),
  );
  return rows[0];
}

async function auditOf(tx: Transaction, entityId: string, action: string) {
  const { rows } = await asOwner(tx, () =>
    tx.execute<{ actor_id: string; before: unknown; after: Record<string, unknown> }>(
      sql`SELECT actor_id, before, after FROM audit_entry
           WHERE entity_id = ${entityId} AND action = ${action} ORDER BY id`,
    ),
  );
  return rows;
}

async function sqlState(tx: Transaction, run: () => Promise<unknown>): Promise<string | null> {
  try {
    await tx.transaction(async () => {
      await run();
    });
    return null;
  } catch (error) {
    if (error instanceof SafeDatabaseError) return error.sqlState ?? null;
    const cause = (error as { cause?: { code?: string } }).cause;
    return cause?.code ?? (error as { code?: string }).code ?? null;
  }
}

describe("a phone change outside an election (D58)", () => {
  it("is applied at once and texts the old number, naming no one", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const m = await aMember(tx, "Test Phone Owner");
      const result = ok(
        await edit(tx, m.id, details({ fullName: "Test Phone Owner", phone: "0701399990" })),
      );
      expect(result.phoneWaiting).toBeUndefined();
      expect((await phoneOf(tx, m.id)).phone_e164).toBe("+254701399990");
      expect(await outbox(tx, result.smsId!)).toEqual({
        phone_e164: m.phone,
        template: "member.phone_changed",
        params: {},
      });
    });
  });

  it("sends nothing when the member had no phone, nor when the phone didn't change", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const m = await aMember(tx, "Test No Phone", { phone: false });
      const added = ok(
        await edit(tx, m.id, details({ fullName: "Test No Phone", phone: "0701399991" })),
      );
      expect(added.smsId).toBeUndefined();
      const renamed = ok(
        await edit(tx, m.id, details({ fullName: "Test Renamed", phone: "0701399991" })),
      );
      expect(renamed.smsId).toBeUndefined();
    });
  });
});

describe("a phone change during an election (D58)", () => {
  it("is held for a second staff user while nominations are open; the rest is saved", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const m = await aMember(tx, "Test Held Voter");
      const outside = await aMember(tx, "Test Other HBC", { hbc: "Zion Freretown" });
      await nominationsOpen(tx);

      const held = ok(
        await edit(tx, m.id, details({ fullName: "Test Held Renamed", phone: "0701399992" })),
      );
      expect(held).toEqual({ ok: true, phoneWaiting: true });
      expect(await phoneOf(tx, m.id)).toEqual({
        phone_e164: m.phone,
        full_name: "Test Held Renamed",
      });
      const pending = await getPendingPhoneChange(tx, m.id);
      expect(pending).toMatchObject({
        phoneE164: "+254701399992",
        reason: "Synthetic reason",
        requestedByUserId: ADMIN.userId,
      });
      expect((await listPendingPhoneChanges(tx)).map((p) => p.memberId)).toContain(m.id);
      const [request] = await auditOf(tx, m.id, "member.request_phone_change");
      expect(request).toMatchObject({
        before: { phoneE164: m.phone },
        after: { phoneE164: "+254701399992", phoneChangeId: pending!.id },
      });
      // The member edit itself records only the name.
      const [edited] = await auditOf(tx, m.id, "member.edit");
      expect(Object.keys(edited!.after).sort()).toEqual(["fullName", "reason"]);

      // While one waits, another phone change is refused; other changes go through.
      expect(
        await edit(tx, m.id, details({ fullName: "Test Held Renamed", phone: "0701399993" })),
      ).toEqual({ ok: false, reason: "phone_change_pending" });

      // A member the election doesn't count changes at once.
      ok(await edit(tx, outside.id, details({ fullName: "Test Other HBC", phone: "0701399994" })));
      expect((await phoneOf(tx, outside.id)).phone_e164).toBe("+254701399994");
    });
  });

  it("is approved only by another staff user, then applied, audited, and the old number texted", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const m = await aMember(tx, "Test Approved Voter");
      await nominationsOpen(tx);
      ok(await edit(tx, m.id, details({ fullName: "Test Approved Voter", phone: "0701399995" })));
      const { id } = (await getPendingPhoneChange(tx, m.id))!;

      const decision = { phoneChangeId: id, rateLimitSecret: RATE_LIMIT_SECRET };
      expect(await approvePhoneChange(tx, { ...decision, actor: ADMIN })).toEqual({
        ok: false,
        reason: "own_request",
      });
      const approved = ok(await approvePhoneChange(tx, { ...decision, actor: SECOND }));
      expect(approved.memberId).toBe(m.id);
      expect((await phoneOf(tx, m.id)).phone_e164).toBe("+254701399995");
      expect(await outbox(tx, approved.smsId!)).toMatchObject({
        phone_e164: m.phone,
        template: "member.phone_changed",
      });
      const [entry] = await auditOf(tx, m.id, "member.approve_phone_change");
      expect(entry).toMatchObject({
        actor_id: SECOND.userId,
        before: { phoneE164: m.phone },
        after: { phoneE164: "+254701399995", phoneChangeId: id },
      });
      // Decided: the number asked for isn't kept on the request.
      const { rows } = await tx.execute<{ status: string; phone_e164: string | null }>(
        sql`SELECT status, phone_e164 FROM phone_change_request WHERE id = ${id}`,
      );
      expect(rows[0]).toEqual({ status: "APPROVED", phone_e164: null });
      expect(await approvePhoneChange(tx, { ...decision, actor: SECOND })).toEqual({
        ok: false,
        reason: "decided",
      });
    });
  });

  it("can be rejected by anyone, withdrawn only by its requester, and goes when the record closes", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const [a, b, c] = [
        await aMember(tx, "Test Rejected Voter"),
        await aMember(tx, "Test Withdrawn Voter"),
        await aMember(tx, "Test Closed Voter"),
      ];
      await nominationsOpen(tx);
      for (const m of [a, b, c]) {
        ok(await edit(tx, m.id, details({ fullName: "Test Voter", noPersonalPhone: true })));
      }
      const idOf = async (memberId: string) => (await getPendingPhoneChange(tx, memberId))!.id;

      ok(await rejectPhoneChange(tx, { phoneChangeId: await idOf(a.id), actor: ADMIN }));
      expect((await phoneOf(tx, a.id)).phone_e164).toBe(a.phone);

      const withdrawing = await idOf(b.id);
      expect(await withdrawPhoneChange(tx, { phoneChangeId: withdrawing, actor: SECOND })).toEqual({
        ok: false,
        reason: "own_request",
      });
      ok(await withdrawPhoneChange(tx, { phoneChangeId: withdrawing, actor: ADMIN }));

      ok(
        await changeMemberStatus(tx, {
          memberId: c.id,
          version: await versionOf(tx, "member", c.id),
          status: "DECEASED",
          reason: "Synthetic reason",
          confirmFinal: true,
          actor: SECOND,
        }),
      );
      for (const m of [a, b, c]) expect(await getPendingPhoneChange(tx, m.id)).toBeNull();
      expect(await auditOf(tx, c.id, "member.withdraw_phone_change")).toHaveLength(1);
    });
  });

  it("is still held after the freeze, for a member of the frozen electorate", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const m = await aMember(tx, "Test Frozen Voter");
      const electionId = await nominationsOpen(tx);
      ok(await recordListCheck(tx, COMMITTEE, listCheck(electionId)));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      expect(
        await edit(tx, m.id, details({ fullName: "Test Frozen Voter", phone: "0701399996" })),
      ).toEqual({ ok: true, phoneWaiting: true });
    });
  });

  it("is refused by the database without an approval, and approved by the requester (EL013, EL014)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const m = await aMember(tx, "Test Guarded Voter");
      await nominationsOpen(tx);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE member SET phone_e164 = '+254701399997' WHERE id = ${m.id}`),
        ),
      ).toBe("EL013");
      await tx.execute(sql`
        INSERT INTO phone_change_request (member_id, phone_e164, reason, requested_by_user_id)
        VALUES (${m.id}, '+254701399997', 'Synthetic reason', ${ADMIN.userId})`);
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE phone_change_request SET status = 'APPROVED',
                           decided_by_user_id = ${ADMIN.userId} WHERE member_id = ${m.id}`),
        ),
      ).toBe("EL014");
      // A request starts PENDING, and its requester and reason never change.
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE phone_change_request SET reason = 'Changed reason'
                          WHERE member_id = ${m.id}`),
        ),
      ).toBe(PG.insufficientPrivilege);
    });
  });
});

/** A valid list check for an HBC election, signed today by the HBC's chairperson. */
const listCheck = (
  electionId: string,
  over: Partial<Parameters<typeof recordListCheck>[2]> = {},
) => ({
  electionId,
  signerName: "Test Chairperson",
  signerRole: "HBC_CHAIR",
  signedOn: nairobiDay(new Date()),
  removeMemberIds: [],
  confirm: true,
  ...over,
});

describe("the list check (D58, D62)", () => {
  it("prints the list, names only and numbered, audited each time; committee only", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const b = await aMember(tx, "Test Bravo");
      const a = await aMember(tx, "Test Alpha");
      await aMember(tx, "Test Elsewhere", { hbc: "Zion Freretown" });
      const electionId = await nominationsOpen(tx);

      expect(await getElectionList(tx, SUPER, electionId)).toEqual({
        ok: false,
        reason: "forbidden",
      });
      const { list } = ok(await getElectionList(tx, COMMITTEE, electionId));
      const mine = list.rows!.filter((r) => [a.id, b.id].includes(r.memberId));
      expect(mine.map((r) => r.name)).toEqual(["Test Alpha", "Test Bravo"]);
      expect(list.rows!.map((r) => r.number)).toEqual(list.rows!.map((_, i) => i + 1));
      expect(Object.keys(list.rows![0]!).sort()).toEqual(["memberId", "name", "number"]);
      expect(list.check).toBeNull();
      const [print] = await auditOf(tx, electionId, "election.print_list");
      expect(print).toMatchObject({
        actor_id: COMMITTEE.userId,
        after: { names: list.rows!.length },
      });

      const parish = await nominationsOpen(tx, { parish: true });
      expect(await getElectionList(tx, COMMITTEE, parish)).toEqual({
        ok: false,
        reason: "wrong_status",
      });
    });
  });

  it("records the signed list once; a removed member leaves the electorate", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const stays = await aMember(tx, "Test Stays");
      const goes = await aMember(tx, "Test Goes");
      const elsewhere = await aMember(tx, "Test Elsewhere", { hbc: "Zion Freretown" });
      const electionId = await nominationsOpen(tx);

      expect(await recordListCheck(tx, SUPER, listCheck(electionId))).toEqual({
        ok: false,
        reason: "forbidden",
      });
      expect(
        await recordListCheck(
          tx,
          COMMITTEE,
          listCheck(electionId, {
            signerName: " ",
            signerRole: "DEPARTMENT_LEADER",
            signedOn: "2026-01-01",
            removeMemberIds: [elsewhere.id],
            confirm: false,
          }),
        ),
      ).toEqual({
        ok: false,
        reason: "invalid",
        fields: ["signerName", "signerRole", "signedOn", "removed", "confirm"],
      });

      expect(
        ok(
          await recordListCheck(
            tx,
            COMMITTEE,
            listCheck(electionId, { removeMemberIds: [goes.id] }),
          ),
        ),
      ).toEqual({ ok: true, removed: 1 });
      const { rows } = await tx.execute<{ member_id: string }>(
        sql`SELECT member_id FROM electorate_members(${electionId}::uuid)`,
      );
      const ids = rows.map((r) => r.member_id);
      expect(ids).toContain(stays.id);
      expect(ids).not.toContain(goes.id);

      const { list } = ok(await getElectionList(tx, COMMITTEE, electionId));
      expect(list.check).toMatchObject({
        signerName: "Test Chairperson",
        signerRole: "HBC_CHAIR",
        recordedByUserId: COMMITTEE.userId,
        removed: [{ memberId: goes.id, name: "Test Goes" }],
      });
      const [recorded] = await auditOf(tx, electionId, "election.record_list_check");
      expect(recorded!.after).toEqual({
        signerRole: "HBC_CHAIR",
        signedOn: nairobiDay(new Date()),
        removed: 1,
      });
      expect(JSON.stringify(recorded)).not.toContain("Test Chairperson");
      expect(await auditOf(tx, electionId, "election.list_removal")).toMatchObject([
        { after: { memberId: goes.id } },
      ]);

      expect(await recordListCheck(tx, COMMITTEE, listCheck(electionId))).toEqual({
        ok: false,
        reason: "already_recorded",
      });
      // The app can't add a removal later, nor change the record. "Later": a check recorded in
      // another transaction, which this one-transaction test stands in for as the owner.
      await asOwner(tx, () =>
        tx.execute(sql`UPDATE election_list_check SET recorded_at = now() - interval '1 hour'
                        WHERE election_id = ${electionId}`),
      );
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`INSERT INTO election_list_removal (election_id, member_id)
                         VALUES (${electionId}, ${stays.id})`),
        ),
      ).toBe("EL001");
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE election_list_check SET signer_name = 'Someone Else'
                          WHERE election_id = ${electionId}`),
        ),
      ).toBe(PG.insufficientPrivilege);
    });
  });

  it("must be recorded before an HBC election's nominations close; not a parish election's (EL012)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      await aMember(tx, "Test Closing Voter");
      const electionId = await nominationsOpen(tx);
      expect(await advance(tx, electionId, "NOMINATIONS_CLOSED")).toEqual({
        ok: false,
        reason: "list_check_pending",
      });
      expect(ok(await getElection(tx, COMMITTEE, electionId)).election.listCheckRecorded).toBe(
        false,
      );
      ok(await recordListCheck(tx, COMMITTEE, listCheck(electionId)));
      ok(await advance(tx, electionId, "NOMINATIONS_CLOSED"));
      // Closed: the list is fixed, and no check is recorded any more.
      const { list } = ok(await getElectionList(tx, COMMITTEE, electionId));
      expect(list.rows).toBeNull();

      const parish = await nominationsOpen(tx, { parish: true });
      expect(ok(await getElection(tx, COMMITTEE, parish)).election.listCheckRecorded).toBeNull();
      ok(await advance(tx, parish, "NOMINATIONS_CLOSED"));
    });
  });
});

describe("the integrity report (D58)", () => {
  it("counts approvals per staff user, imports, transfers and phone changes, naming no member", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      await aMember(tx, "Test Approved", { registered: true });
      await aMember(tx, "Test Imported", { imported: true });
      const mover = await aMember(tx, "Test Mover", { hbc: "Zion Freretown" });
      const phone = await aMember(tx, "Test New Phone");
      ok(await edit(tx, phone.id, details({ fullName: "Test New Phone", phone: "0701399998" })));
      // A transfer into Jerusalem a day ago, as the owner (the app can't date a period back).
      await asOwner(tx, async () => {
        const jerusalem = await hbcId(tx, "Jerusalem");
        await tx.execute(sql`UPDATE member_hbc_assignment SET valid_to = now() - interval '1 day'
                              WHERE member_id = ${mover.id} AND valid_to IS NULL`);
        await tx.execute(sql`INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
                             VALUES (${mover.id}, ${jerusalem}, now() - interval '1 day')`);
      });
      const electionId = await nominationsOpen(tx);

      expect(await getIntegrityReport(tx, SUPER, electionId)).toEqual({
        ok: false,
        reason: "forbidden",
      });
      const { report } = ok(await getIntegrityReport(tx, COMMITTEE, electionId));
      expect(report.frozen).toBe(false);
      expect(report.approvalsByStaff).toContainEqual({
        userId: ADMIN.userId,
        count: expect.any(Number),
      });
      expect(report.approvals).toBeGreaterThanOrEqual(1);
      expect(report.imports).toBeGreaterThanOrEqual(1);
      expect(report.hbcTransfers!.into).toBeGreaterThanOrEqual(1);
      expect(report.departments).toBeNull();
      expect(report.phoneChanges.applied).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(report)).not.toMatch(/Test (Approved|Imported|Mover|New Phone)/);
      expect(report.until.getTime() - report.from.getTime()).toBeGreaterThanOrEqual(
        30 * 24 * 3600_000,
      );

      // Nothing before nominations open.
      const { electionId: draft } = ok(
        await createElection(tx, COMMITTEE, {
          roundId: null,
          title: "Safeguards draft 139",
          scope: { type: "PARISH" },
        }),
      );
      expect(await getIntegrityReport(tx, COMMITTEE, draft)).toEqual({
        ok: false,
        reason: "wrong_status",
      });
    });
  });
});
