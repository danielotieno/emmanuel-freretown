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
      ok(await recordListCheck(tx, COMMITTEE, await listCheck(tx, electionId)));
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
/** The list code as the sheet prints it now (opening the list is audited as a print). */
async function codeOf(tx: Transaction, electionId: string) {
  const result = await getElectionList(tx, COMMITTEE, electionId);
  return result.ok ? (result.list.code ?? "") : "";
}

const listCheck = async (
  tx: Transaction,
  electionId: string,
  over: Partial<Parameters<typeof recordListCheck>[2]> = {},
) => ({
  electionId,
  listCode: await codeOf(tx, electionId),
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

      expect(await recordListCheck(tx, SUPER, await listCheck(tx, electionId))).toEqual({
        ok: false,
        reason: "forbidden",
      });
      expect(
        await recordListCheck(
          tx,
          COMMITTEE,
          await listCheck(tx, electionId, {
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
            await listCheck(tx, electionId, { removeMemberIds: [goes.id] }),
          ),
        ),
      ).toEqual({ ok: true, removed: 1, confirmed: 0 });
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

      expect(await recordListCheck(tx, COMMITTEE, await listCheck(tx, electionId))).toEqual({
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
      ok(await recordListCheck(tx, COMMITTEE, await listCheck(tx, electionId)));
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

async function departmentId(tx: Transaction, name: string) {
  const { rows } = await tx.execute<{ id: string }>(
    sql`SELECT id FROM department WHERE name = ${name}`,
  );
  return rows[0]!.id;
}

/**
 * A department period, as the owner: declared two days ago unless `from` says otherwise, already
 * confirmed by an earlier list (`confirmed`), or ended now (`closed`).
 */
async function declare(
  tx: Transaction,
  memberId: string,
  department: string,
  options: { from?: string; confirmed?: boolean; closed?: boolean } = {},
) {
  const unit = await departmentId(tx, department);
  return asOwner(tx, async () => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO department_membership (member_id, department_id, state, valid_from, valid_to,
                                         confirmed_by_user_id, confirmed_at)
      VALUES (${memberId}, ${unit}, ${options.confirmed ? "CONFIRMED" : "DECLARED"},
              now() - ${options.from ?? "2 days"}::interval,
              ${options.closed ? sql`now()` : null},
              ${options.confirmed ? "test-earlier-171" : null},
              ${options.confirmed ? sql`now() - interval '1 day'` : null})
      RETURNING id`);
    return rows[0]!.id;
  });
}

/** KAYO's election (unless named), with nominations open. */
async function departmentNominationsOpen(tx: Transaction, department = "KAYO") {
  const { electionId } = ok(
    await createElection(tx, COMMITTEE, {
      roundId: null,
      title: "Roster test 171",
      scope: { type: "DEPARTMENT", departmentId: await departmentId(tx, department) },
    }),
  );
  ok(await advance(tx, electionId, "NOMINATIONS_OPEN"));
  return electionId;
}

/**
 * Moves the moment nominations opened back, so a test in one transaction can have something
 * happen after it: only election_guard sets it, so the guard is off for one statement, as the
 * owner (rolled back with the test).
 */
async function openedAgo(tx: Transaction, electionId: string, interval: string) {
  await asOwner(tx, async () => {
    await tx.execute(sql`ALTER TABLE election DISABLE TRIGGER election_guard`);
    await tx.execute(sql`UPDATE election SET nominations_opened_at = now() - ${interval}::interval
                          WHERE id = ${electionId}`);
    await tx.execute(sql`ALTER TABLE election ENABLE TRIGGER election_guard`);
  });
}

async function periodOf(tx: Transaction, periodId: string) {
  const { rows } = await tx.execute<{
    state: string;
    confirmed_by_user_id: string | null;
    confirmed_in_election_id: string | null;
  }>(sql`SELECT state, confirmed_by_user_id, confirmed_in_election_id
           FROM department_membership WHERE id = ${periodId}`);
  return rows[0]!;
}

async function electorate(tx: Transaction, electionId: string) {
  const { rows } = await tx.execute<{ member_id: string }>(
    sql`SELECT member_id FROM electorate_members(${electionId}::uuid)`,
  );
  return rows.map((r) => r.member_id);
}

const roster = async (
  tx: Transaction,
  electionId: string,
  listed: string[],
  over: Partial<Parameters<typeof recordListCheck>[2]> = {},
) => ({
  electionId,
  listCode: await codeOf(tx, electionId),
  signerName: "Test Leader",
  signerRole: "DEPARTMENT_LEADER",
  signedOn: nairobiDay(new Date()),
  belongMemberIds: [],
  listedMemberIds: listed,
  confirm: true,
  ...over,
});

describe("the department roster (#171, D62)", () => {
  it("lists everyone who declared the department before nominations opened, names only", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const declared = await aMember(tx, "Test Declared");
      const confirmed = await aMember(tx, "Test Confirmed");
      const leftDeclared = await aMember(tx, "Test Left Declared");
      const leftConfirmed = await aMember(tx, "Test Left Confirmed");
      const late = await aMember(tx, "Test Late");
      const other = await aMember(tx, "Test Other Department");
      const gone = await aMember(tx, "Test Deceased");
      await declare(tx, declared.id, "KAYO");
      await declare(tx, confirmed.id, "KAYO", { confirmed: true });
      // Ended after nominations opened: a confirmed one still counts (D54); a declared one
      // can't be confirmed any more, so isn't listed.
      await declare(tx, leftDeclared.id, "KAYO", { closed: true });
      await declare(tx, leftConfirmed.id, "KAYO", { confirmed: true, closed: true });
      await declare(tx, late.id, "KAYO", { from: "0 seconds" });
      await declare(tx, other.id, "Evangelism");
      await declare(tx, gone.id, "KAYO");
      const electionId = await departmentNominationsOpen(tx);
      await openedAgo(tx, electionId, "1 hour");
      await asOwner(tx, () =>
        tx.execute(sql`UPDATE member SET status = 'DECEASED', status_reason = 'Synthetic reason'
                        WHERE id = ${gone.id}`),
      );

      const { list } = ok(await getElectionList(tx, COMMITTEE, electionId));
      const names = list.rows!.map((r) => r.name);
      expect(names).toEqual(
        expect.arrayContaining(["Test Confirmed", "Test Declared", "Test Left Confirmed"]),
      );
      for (const absent of [
        "Test Left Declared",
        "Test Late",
        "Test Other Department",
        "Test Deceased",
      ]) {
        expect(names).not.toContain(absent);
      }
      expect(Object.keys(list.rows![0]!).sort()).toEqual(["memberId", "name", "number"]);
      expect(list.rows!.map((r) => r.number)).toEqual(list.rows!.map((_, i) => i + 1));
      const [print] = await auditOf(tx, electionId, "election.print_list");
      expect(print!.after).toEqual({ names: list.rows!.length });
    });
  });

  it("confirms who the leader marked as belonging; an unmarked confirmed member leaves the list", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const a = await aMember(tx, "Test Roster Alpha");
      const b = await aMember(tx, "Test Roster Bravo");
      const c = await aMember(tx, "Test Roster Charlie");
      const d = await aMember(tx, "Test Roster Delta");
      const outsider = await aMember(tx, "Test Roster Outsider");
      const aPeriod = await declare(tx, a.id, "KAYO");
      const bPeriod = await declare(tx, b.id, "KAYO");
      await declare(tx, c.id, "KAYO", { confirmed: true });
      const dPeriod = await declare(tx, d.id, "KAYO", { confirmed: true });
      const electionId = await departmentNominationsOpen(tx);
      const listed = ok(await getElectionList(tx, COMMITTEE, electionId)).list.rows!.map(
        (r) => r.memberId,
      );
      const before = await electorate(tx, electionId);
      expect(before).toEqual(expect.arrayContaining([c.id, d.id]));
      expect(before).not.toContain(a.id);

      expect(await recordListCheck(tx, SUPER, await roster(tx, electionId, listed))).toEqual({
        ok: false,
        reason: "forbidden",
      });
      // The rows shown must be the list now; every tick one of them; no HBC-style removal.
      for (const over of [
        { listedMemberIds: listed.filter((id) => id !== b.id) },
        { belongMemberIds: [outsider.id] },
        { removeMemberIds: [c.id] },
        { signerRole: "HBC_CHAIR" },
        { listCode: "0000-0000" },
      ]) {
        const refused = await recordListCheck(
          tx,
          COMMITTEE,
          await roster(tx, electionId, listed, over),
        );
        expect(refused).toMatchObject({ ok: false, reason: "invalid" });
      }

      expect(
        await recordListCheck(
          tx,
          COMMITTEE,
          await roster(tx, electionId, listed, { belongMemberIds: [a.id, d.id] }),
        ),
      ).toEqual({ ok: true, removed: 1, confirmed: 1 });

      expect(await periodOf(tx, aPeriod)).toEqual({
        state: "CONFIRMED",
        confirmed_by_user_id: COMMITTEE.userId,
        confirmed_in_election_id: electionId,
      });
      expect((await periodOf(tx, bPeriod)).state).toBe("DECLARED");
      expect((await periodOf(tx, dPeriod)).confirmed_in_election_id).toBeNull();
      const after = await electorate(tx, electionId);
      expect(after).toEqual(expect.arrayContaining([a.id, d.id]));
      expect(after).not.toContain(b.id);
      expect(after).not.toContain(c.id);

      const [recorded] = await auditOf(tx, electionId, "election.record_list_check");
      expect(recorded!.after).toEqual({
        signerRole: "DEPARTMENT_LEADER",
        signedOn: nairobiDay(new Date()),
        removed: 1,
        confirmed: 1,
      });
      expect(await auditOf(tx, electionId, "election.list_removal")).toMatchObject([
        { after: { memberId: c.id } },
      ]);
      const [confirmation] = await auditOf(tx, a.id, "member.confirm_department");
      expect(confirmation).toMatchObject({
        actor_id: COMMITTEE.userId,
        before: { state: "DECLARED" },
        after: {
          state: "CONFIRMED",
          departmentId: await departmentId(tx, "KAYO"),
          electionId,
        },
      });
      const { rows: everything } = await asOwner(tx, () =>
        tx.execute(sql`SELECT after FROM audit_entry WHERE entity_id IN (${electionId}, ${a.id})`),
      );
      expect(JSON.stringify(everything)).not.toContain("Test Leader");

      const { list } = ok(await getElectionList(tx, COMMITTEE, electionId));
      expect(list.check).toMatchObject({
        signerName: "Test Leader",
        signerRole: "DEPARTMENT_LEADER",
        confirmed: 1,
        removed: [{ memberId: c.id, name: "Test Roster Charlie" }],
      });
      const { report } = ok(await getIntegrityReport(tx, COMMITTEE, electionId));
      expect(report.departments!.confirmationsByCommitteeMember).toContainEqual({
        userId: COMMITTEE.userId,
        count: 1,
      });
      expect(await recordListCheck(tx, COMMITTEE, await roster(tx, electionId, listed))).toEqual({
        ok: false,
        reason: "already_recorded",
      });
    });
  });

  it("refuses a sheet printed before the list changed: its list code no longer matches", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const stays = await aMember(tx, "Test Code Stays");
      const leaves = await aMember(tx, "Test Code Leaves");
      await declare(tx, stays.id, "KAYO");
      const leavesPeriod = await declare(tx, leaves.id, "KAYO");
      const electionId = await departmentNominationsOpen(tx);
      const printed = await codeOf(tx, electionId);
      expect(printed).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
      // After printing, a Membership Administrator removes the department: rows renumber.
      await asOwner(tx, () =>
        tx.execute(
          sql`UPDATE department_membership SET valid_to = now() WHERE id = ${leavesPeriod}`,
        ),
      );
      const listed = ok(await getElectionList(tx, COMMITTEE, electionId)).list.rows!.map(
        (r) => r.memberId,
      );
      expect(listed).not.toContain(leaves.id);
      const sheet = { belongMemberIds: [stays.id], listCode: printed.toLowerCase() };
      expect(
        await recordListCheck(tx, COMMITTEE, await roster(tx, electionId, listed, sheet)),
      ).toEqual({ ok: false, reason: "invalid", fields: ["listCode"] });
      // Printed again, the new code goes through; case, spaces and dashes don't matter.
      const reprinted = (await codeOf(tx, electionId)).replace("-", " ").toLowerCase();
      ok(
        await recordListCheck(
          tx,
          COMMITTEE,
          await roster(tx, electionId, listed, { ...sheet, listCode: reprinted }),
        ),
      );
    });
  });

  it("confirms no one in an HBC election", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const member = await aMember(tx, "Test HBC Member");
      const electionId = await nominationsOpen(tx);
      const result = await recordListCheck(
        tx,
        COMMITTEE,
        await listCheck(tx, electionId, { belongMemberIds: [member.id] }),
      );
      expect(result).toEqual({ ok: false, reason: "invalid", fields: ["removed"] });
      expect(ok(await getElectionList(tx, COMMITTEE, electionId)).list.check).toBeNull();
    });
  });

  it("is confirmed by the database only on its department's signed list, declared before nominations opened (§4)", async () => {
    await rolledBack(db, async (tx) => {
      await asApp(tx);
      const early = await aMember(tx, "Test Early");
      const late = await aMember(tx, "Test Late Declared");
      const other = await aMember(tx, "Test Other Unit");
      const signed = await aMember(tx, "Test Signed");
      const newcomer = await aMember(tx, "Test Approved Late");
      const deceased = await aMember(tx, "Test Deceased Member");
      const earlyPeriod = await declare(tx, early.id, "KAYO");
      const signedPeriod = await declare(tx, signed.id, "KAYO");
      const otherPeriod = await declare(tx, other.id, "Evangelism");
      const newcomerPeriod = await declare(tx, newcomer.id, "KAYO");
      const deceasedPeriod = await declare(tx, deceased.id, "KAYO");
      const electionId = await departmentNominationsOpen(tx);
      await openedAgo(tx, electionId, "1 hour");
      const latePeriod = await declare(tx, late.id, "KAYO", { from: "0 seconds" });
      // Approved after nominations opened (D22), and deceased (D71): neither can be listed.
      await asOwner(tx, async () => {
        await tx.execute(sql`UPDATE member SET created_at = now() WHERE id = ${newcomer.id}`);
        await tx.execute(sql`UPDATE member SET status = 'DECEASED', status_reason = 'Synthetic reason'
                              WHERE id = ${deceased.id}`);
      });
      const confirm = (periodId: string, election: string | null) =>
        sqlState(tx, () =>
          tx.execute(sql`UPDATE department_membership
                            SET state = 'CONFIRMED', confirmed_by_user_id = 'test-direct-171',
                                confirmed_at = now(), confirmed_in_election_id = ${election}
                          WHERE id = ${periodId}`),
        );

      // No signed list yet.
      expect(await confirm(earlyPeriod, null)).toBe(PG.checkViolation);
      expect(await confirm(earlyPeriod, electionId)).toBe(PG.checkViolation);

      const listed = ok(await getElectionList(tx, COMMITTEE, electionId)).list.rows!.map(
        (r) => r.memberId,
      );
      ok(
        await recordListCheck(
          tx,
          COMMITTEE,
          await roster(tx, electionId, listed, { belongMemberIds: [signed.id] }),
        ),
      );
      expect((await periodOf(tx, signedPeriod)).confirmed_in_election_id).toBe(electionId);
      // A period begun after nominations opened, or of another department, isn't confirmed on it.
      expect(await confirm(latePeriod, electionId)).toBe(PG.checkViolation);
      expect(await confirm(otherPeriod, electionId)).toBe(PG.checkViolation);
      expect(await confirm(newcomerPeriod, electionId)).toBe(PG.checkViolation);
      expect(await confirm(deceasedPeriod, electionId)).toBe(PG.checkViolation);
      // Nor rewritten: the list a confirmation names never changes, nor is it undone.
      expect(
        await sqlState(tx, () =>
          tx.execute(sql`UPDATE department_membership SET confirmed_in_election_id = NULL
                          WHERE id = ${signedPeriod}`),
        ),
      ).toBe(PG.checkViolation);
      // Later: a list check recorded in another transaction, which this one stands in for.
      await asOwner(tx, () =>
        tx.execute(sql`UPDATE election_list_check SET recorded_at = now() - interval '1 hour'
                        WHERE election_id = ${electionId}`),
      );
      expect(await confirm(earlyPeriod, electionId)).toBe(PG.checkViolation);
    });
  });

  describe("authorisation for every role/action pair (rule 1, §7.4, D62)", () => {
    const ROLES: (StaffRole | "none")[] = [
      "ELECTION_COMMITTEE_MEMBER",
      "SUPER_ADMIN",
      "MEMBERSHIP_ADMIN",
      "REGISTRATION_OFFICER",
      "none",
    ];
    for (const role of ROLES) {
      it(`${role}`, async () => {
        await rolledBack(db, async (tx) => {
          await asApp(tx);
          const member = await aMember(tx, "Test Roles Member");
          await declare(tx, member.id, "KAYO");
          const electionId = await departmentNominationsOpen(tx);
          const actor = actorWith(role === "none" ? [] : [role], "test-roles-171");
          const list = await getElectionList(tx, actor, electionId);
          const listed = list.ok ? list.list.rows!.map((r) => r.memberId) : [member.id];
          const record = await recordListCheck(
            tx,
            actor,
            await roster(tx, electionId, listed, { belongMemberIds: [member.id] }),
          );
          const allowed = role === "ELECTION_COMMITTEE_MEMBER";
          for (const result of [list, record]) {
            expect(result.ok ? "ok" : result.reason).toBe(allowed ? "ok" : "forbidden");
          }
        });
      });
    }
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
