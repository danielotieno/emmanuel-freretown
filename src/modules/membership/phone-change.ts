import { and, asc, eq, sql } from "drizzle-orm";
import {
  isUniqueViolation,
  safeQuery,
  SafeDatabaseError,
  type DbOrTx,
  type Transaction,
} from "../../db";
import { member, phoneChangeRequest } from "../../db/schema";
import * as audit from "../audit";
import { enqueueSms } from "../notifications";
import { checkStaffSmsLimits } from "../verification";

/**
 * Phone changes held for a second staff user (D58, #139, database-design.md §7.11). While an
 * election that counts a member is between nominations open and voting closed, a Membership
 * Administrator's change of that member's phone waits as a request (`editMemberDetails`), and
 * another Membership Administrator or a Super Administrator approves or rejects it here. The
 * database refuses the phone change itself without an approval in the same transaction
 * (`member_phone_guard`, EL013), and an approval by the requester (EL014).
 *
 * Whenever a member's phone changes, the old number is texted, naming no one (D58).
 *
 * Callers check for a Membership Administrator first (CLAUDE.md rule 1; a Super Administrator
 * qualifies); these functions enforce everything about the request itself.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Keys the hourly SMS limits the old number's SMS counts against (rule 8). */
export interface SmsLimitSecret {
  rateLimitSecret: string;
}

/** Whether changing this member's phone now needs a second staff user (D58). */
export async function needsApproval(db: DbOrTx, memberId: string): Promise<boolean> {
  const { rows } = await safeQuery(() =>
    db.execute<{ held: boolean }>(
      sql`SELECT public.phone_change_needs_approval(${memberId}::uuid) AS held`,
    ),
  );
  return rows[0]?.held === true;
}

class Refused extends Error {
  constructor(readonly reason: PhoneChangeRefusal) {
    super(reason);
  }
}

/** The old number's SMS would pass an hourly limit (rule 8): the change is refused. */
export class SmsLimitReached extends Error {
  constructor(readonly reason: "sms_limit_staff" | "sms_limit_phone") {
    super(reason);
  }
}

/**
 * Queues the `member.phone_changed` SMS to the old number in the change's transaction (D58),
 * after counting it against the staff user's and the number's hourly limits (rule 8): over a
 * limit, the change is refused and nothing is saved. Returns the outbox id, to send after the
 * commit.
 */
export async function textOldNumber(
  tx: Transaction,
  sms: { oldPhoneE164: string; language: "en" | "sw"; staffUserId: string } & SmsLimitSecret,
): Promise<string> {
  const limits = await checkStaffSmsLimits(
    tx,
    { phoneE164: sms.oldPhoneE164, staffUserId: sms.staffUserId },
    sms.rateLimitSecret,
  );
  if (!limits.allowed) {
    throw new SmsLimitReached(limits.reason === "staff" ? "sms_limit_staff" : "sms_limit_phone");
  }
  return enqueueSms(tx, {
    phoneE164: sms.oldPhoneE164,
    template: "member.phone_changed",
    language: sms.language,
    params: {},
  });
}

/** A phone change waiting for approval, as the member's page shows it. */
export interface PendingPhoneChange {
  id: string;
  /** The number asked for; null for "no personal phone". */
  phoneE164: string | null;
  reason: string;
  requestedByUserId: string;
  requestedAt: Date;
}

/** The member's phone change waiting for approval, if there is one (D58). */
export async function getPendingPhoneChange(
  db: DbOrTx,
  memberId: string,
): Promise<PendingPhoneChange | null> {
  if (!UUID.test(memberId)) return null;
  const [row] = await safeQuery(() =>
    db
      .select({
        id: phoneChangeRequest.id,
        phoneE164: phoneChangeRequest.phoneE164,
        reason: phoneChangeRequest.reason,
        requestedByUserId: phoneChangeRequest.requestedByUserId,
        requestedAt: phoneChangeRequest.requestedAt,
      })
      .from(phoneChangeRequest)
      .where(
        and(eq(phoneChangeRequest.memberId, memberId), eq(phoneChangeRequest.status, "PENDING")),
      ),
  );
  return row ?? null;
}

/** A phone change waiting for approval, in the list on the members page. */
export interface PendingPhoneChangeItem {
  id: string;
  memberId: string;
  /** The member's name; null only once D45's removal has run. */
  fullName: string | null;
  requestedByUserId: string;
  requestedAt: Date;
}

/**
 * Every phone change waiting for approval, oldest first (D58). A list: viewing it is not
 * recorded (D31), and it shows no phone number.
 */
export async function listPendingPhoneChanges(db: DbOrTx): Promise<PendingPhoneChangeItem[]> {
  return safeQuery(() =>
    db
      .select({
        id: phoneChangeRequest.id,
        memberId: phoneChangeRequest.memberId,
        fullName: member.fullName,
        requestedByUserId: phoneChangeRequest.requestedByUserId,
        requestedAt: phoneChangeRequest.requestedAt,
      })
      .from(phoneChangeRequest)
      .innerJoin(member, eq(member.id, phoneChangeRequest.memberId))
      .where(eq(phoneChangeRequest.status, "PENDING"))
      .orderBy(asc(phoneChangeRequest.requestedAt)),
  );
}

/**
 * Why a decision on a phone change was refused.
 * - `not_found`: no such request.
 * - `decided`: already approved, rejected or withdrawn.
 * - `own_request`: whoever asked for it can't approve it (D58, EL014); and only they withdraw it.
 * - `closed`: the member is deceased or transferred out.
 * - `phone_held`: the number now belongs to another active or inactive member (D20).
 * - `sms_limit_staff`, `sms_limit_phone`: the old number's SMS would pass an hourly limit.
 */
export type PhoneChangeRefusal =
  | "not_found"
  | "decided"
  | "own_request"
  | "closed"
  | "phone_held"
  | "sms_limit_staff"
  | "sms_limit_phone";

export type PhoneChangeResult =
  { ok: true; memberId: string; smsId: string | null } | { ok: false; reason: PhoneChangeRefusal };

interface Decision {
  phoneChangeId: string;
  actor: audit.StaffActor;
  requestId?: string;
}

/** Locks a request and refuses it unless it is still PENDING. */
async function lockPending(tx: Transaction, phoneChangeId: string) {
  if (!UUID.test(phoneChangeId)) throw new Refused("not_found");
  const [request] = await tx
    .select()
    .from(phoneChangeRequest)
    .where(eq(phoneChangeRequest.id, phoneChangeId))
    .for("update");
  if (!request) throw new Refused("not_found");
  if (request.status !== "PENDING") throw new Refused("decided");
  return request;
}

async function decide(
  db: DbOrTx,
  work: (tx: Transaction) => Promise<{ memberId: string; smsId: string | null }>,
): Promise<PhoneChangeResult> {
  try {
    const done = await safeQuery(() => db.transaction(work));
    return { ok: true, ...done };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    if (error instanceof SmsLimitReached) return { ok: false, reason: error.reason };
    if (error instanceof SafeDatabaseError && error.sqlState === "EL014") {
      return { ok: false, reason: "own_request" };
    }
    throw error;
  }
}

/**
 * Approves a held phone change (D58): by a staff user other than the one who asked for it, in
 * one transaction that applies the number to the member (a number now held by another member is
 * refused, D20), writes `member.approve_phone_change` with the old and new numbers, and queues
 * the old number's SMS if the member had one. Send that after the commit with `smsId`.
 */
export async function approvePhoneChange(
  db: DbOrTx,
  decision: Decision & SmsLimitSecret,
): Promise<PhoneChangeResult> {
  return decide(db, async (tx) => {
    // The member first, then the request: the order every path that holds both takes (an edit
    // filing a request, a status change withdrawing one), so two of them never deadlock. A
    // request's member never changes, so reading it before the lock is safe.
    if (!UUID.test(decision.phoneChangeId)) throw new Refused("not_found");
    const [target] = await tx
      .select({ memberId: phoneChangeRequest.memberId })
      .from(phoneChangeRequest)
      .where(eq(phoneChangeRequest.id, decision.phoneChangeId));
    if (!target) throw new Refused("not_found");
    const [locked] = await tx
      .select({ status: member.status, phoneE164: member.phoneE164, language: member.language })
      .from(member)
      .where(eq(member.id, target.memberId))
      .for("update");
    if (!locked) throw new Refused("not_found");
    const request = await lockPending(tx, decision.phoneChangeId);
    if (request.requestedByUserId === decision.actor.userId) throw new Refused("own_request");
    if (locked.status === "DECEASED" || locked.status === "TRANSFERRED_OUT") {
      throw new Refused("closed");
    }
    const phoneE164 = request.phoneE164;

    // First the decision (the guard clears the number asked for), so that the member's guard
    // finds the approval in this transaction.
    await tx
      .update(phoneChangeRequest)
      .set({ status: "APPROVED", decidedByUserId: decision.actor.userId })
      .where(eq(phoneChangeRequest.id, request.id));
    try {
      await safeQuery(() =>
        tx.transaction((savepoint) =>
          savepoint
            .update(member)
            .set({ phoneE164, version: sql`${member.version} + 1`, updatedAt: sql`now()` })
            .where(eq(member.id, request.memberId)),
        ),
      );
    } catch (error) {
      if (isUniqueViolation(error, "member_phone_uq")) throw new Refused("phone_held");
      throw error;
    }
    await audit.write(tx, {
      actor: decision.actor,
      action: "member.approve_phone_change",
      entityType: "member",
      entityId: request.memberId,
      before: { phoneE164: locked.phoneE164 },
      after: { phoneE164, phoneChangeId: request.id },
      requestId: decision.requestId,
    });
    const smsId =
      locked.phoneE164 && locked.phoneE164 !== phoneE164
        ? await textOldNumber(tx, {
            oldPhoneE164: locked.phoneE164,
            language: locked.language,
            staffUserId: decision.actor.userId,
            rateLimitSecret: decision.rateLimitSecret,
          })
        : null;
    return { memberId: request.memberId, smsId };
  });
}

/** Rejects a held phone change (D58); any Membership Administrator, its requester included. */
export async function rejectPhoneChange(
  db: DbOrTx,
  decision: Decision,
): Promise<PhoneChangeResult> {
  return decide(db, async (tx) => {
    const request = await lockPending(tx, decision.phoneChangeId);
    await tx
      .update(phoneChangeRequest)
      .set({ status: "REJECTED", decidedByUserId: decision.actor.userId })
      .where(eq(phoneChangeRequest.id, request.id));
    await audit.write(tx, {
      actor: decision.actor,
      action: "member.reject_phone_change",
      entityType: "member",
      entityId: request.memberId,
      after: { phoneChangeId: request.id },
      requestId: decision.requestId,
    });
    return { memberId: request.memberId, smsId: null };
  });
}

/** Withdraws a held phone change (D58): only by whoever asked for it. */
export async function withdrawPhoneChange(
  db: DbOrTx,
  decision: Decision,
): Promise<PhoneChangeResult> {
  return decide(db, async (tx) => {
    const request = await lockPending(tx, decision.phoneChangeId);
    if (request.requestedByUserId !== decision.actor.userId) throw new Refused("own_request");
    await withdraw(tx, request, decision);
    return { memberId: request.memberId, smsId: null };
  });
}

async function withdraw(
  tx: Transaction,
  request: { id: string; memberId: string },
  decision: { actor: audit.StaffActor; requestId?: string },
) {
  await tx
    .update(phoneChangeRequest)
    .set({ status: "WITHDRAWN", decidedByUserId: decision.actor.userId })
    .where(eq(phoneChangeRequest.id, request.id));
  await audit.write(tx, {
    actor: decision.actor,
    action: "member.withdraw_phone_change",
    entityType: "member",
    entityId: request.memberId,
    after: { phoneChangeId: request.id },
    requestId: decision.requestId,
  });
}

/**
 * Withdraws the member's held phone change, if any, in the caller's transaction: when the record
 * is closed (deceased or transferred out), the change can never be approved (D58).
 */
export async function withdrawPending(
  tx: Transaction,
  closing: { memberId: string; actor: audit.StaffActor; requestId?: string },
): Promise<void> {
  const [request] = await tx
    .select({ id: phoneChangeRequest.id, memberId: phoneChangeRequest.memberId })
    .from(phoneChangeRequest)
    .where(
      and(
        eq(phoneChangeRequest.memberId, closing.memberId),
        eq(phoneChangeRequest.status, "PENDING"),
      ),
    )
    .for("update");
  if (request) await withdraw(tx, request, closing);
}
