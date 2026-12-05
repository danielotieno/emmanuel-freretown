"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { getDb, getDbOpener } from "@/app/_lib/db";
import { getEnv, jobQueue, secret, smsProvider } from "@/app/_lib/env";
import { getLogger } from "@/app/_lib/log";
import { requireStaff } from "@/app/_lib/staff";
import {
  approvePhoneChange,
  changeMemberStatus,
  editMemberDetails,
  rejectPhoneChange,
  transferMemberHbc,
  withdrawPhoneChange,
  type MemberChangeRefusal,
  type MemberChangeResult,
  type MemberDetailsFields,
  type MemberFieldError,
  type PhoneChangeRefusal,
  type PhoneChangeResult,
} from "@/modules/membership";
import { sendNow } from "@/modules/notifications";
import { OTP_LIMITS } from "@/modules/verification";

/**
 * A Membership Administrator changes a member record (FR-6, #22): the details, the HBC or the
 * status, each with a reason. Every action checks the staff session and role first (CLAUDE.md
 * rule 1; a Super Administrator qualifies); the membership module checks everything else.
 * Staff screens are English-only in Release 1 (NFR-5).
 */

export interface MemberFormState {
  /** A message for the whole form. */
  error?: string;
  errors?: Partial<Record<string, string>>;
  /** What was entered, shown again after a refusal so nothing has to be typed twice. */
  values?: Record<string, string | boolean | string[]>;
}

const REFUSALS: Record<Exclude<MemberChangeRefusal, "invalid">, string> = {
  not_found: "This member record no longer exists.",
  stale:
    "Someone else changed this record since you opened it. Its latest state is shown: check it and try again.",
  closed: "This member is deceased or transferred out, so the record can't be changed.",
  unchanged: "Nothing would change. Change something, or leave the form.",
  units: "The HBC or a department chosen is no longer available. Choose another (BR-04).",
  phone_held:
    "This mobile number belongs to another member (D20). Each member needs a number of their own; agree with both who keeps it (D28).",
  phone_change_pending:
    "A phone change for this member is already waiting for approval (D58). Approve, reject or withdraw it first, then change the number again.",
  sms_limit_staff: `Changing a mobile number texts the old number (D58), and you have reached your limit of ${OTP_LIMITS.staff.limit} SMS an hour. Nothing was changed. Please try again later.`,
  sms_limit_phone: `Changing a mobile number texts the old number (D58), and that number has reached its limit of ${OTP_LIMITS.phoneHourly.limit} SMS an hour. Nothing was changed. Please try again later.`,
};

const PHONE_CHANGE_REFUSALS: Record<PhoneChangeRefusal, string> = {
  not_found: "This phone change no longer exists.",
  decided:
    "Someone else already decided this phone change. Its outcome is in the audit trail below.",
  own_request:
    "You asked for this phone change, so another Membership Administrator or a Super Administrator must approve it (D58). You can withdraw it.",
  closed: "This member is deceased or transferred out, so the record can't be changed.",
  phone_held:
    "This mobile number now belongs to another member (D20). Reject the change, and agree with both who keeps the number (D28).",
  sms_limit_staff: REFUSALS.sms_limit_staff,
  sms_limit_phone: REFUSALS.sms_limit_phone,
};

const FIELD_MESSAGES: Record<string, Partial<Record<MemberFieldError, string>>> = {
  fullName: {
    required: "Enter the member's full name.",
    too_short: "The name must be at least 2 characters.",
    too_long: "The name must be 120 characters or fewer.",
    invalid: "Remove the unusual characters from the name.",
  },
  phone: {
    required: "Enter the member's mobile number, or tick No personal phone.",
    invalid: "Enter a Kenyan mobile number, such as 0712 345 678.",
  },
  language: { required: "Choose the SMS language." },
  hbcId: { required: "Choose the new HBC." },
  status: { required: "Choose the new status." },
  confirmFinal: {
    required: "Tick to confirm this is the right member: deceased and transferred out are final.",
  },
  reason: {
    required: "Give the reason for this change.",
    too_short: "The reason must be at least 3 characters.",
    too_long: "The reason must be 500 characters or fewer.",
    invalid: "Remove the unusual characters from the reason.",
  },
};

function text(form: FormData, name: string, max = 500): string {
  const value = form.get(name);
  return typeof value === "string" ? value.slice(0, max) : "";
}

async function common(form: FormData) {
  return {
    memberId: text(form, "memberId", 64),
    version: Number.isInteger(Number(form.get("version"))) ? Number(form.get("version")) : -1,
    reason: text(form, "reason", 600),
    requestId: (await headers()).get("x-request-id") ?? undefined,
  };
}

/** Keys the hourly SMS limits the old number's SMS counts against (rule 8). */
async function rateLimitSecret(): Promise<string> {
  return secret(await getEnv(), "RATE_LIMIT_SECRET");
}

/** Sends the old number's SMS (D58) after the response, if the change queued one. */
async function sendAfter(smsId: string | null | undefined): Promise<void> {
  if (!smsId) return;
  const log = await getLogger();
  const env = await getEnv();
  const openDb = await getDbOpener();
  const provider = smsProvider(env);
  const jobs = jobQueue(env);
  after(() =>
    sendNow(openDb, smsId, { provider, jobs }).catch((error: unknown) =>
      log.error("member.sms_failed", error),
    ),
  );
}

/** Turns the module's answer into the form's state, or goes back to the record on success. */
async function answer(
  result: MemberChangeResult<string>,
  memberId: string,
  done: string,
  values: MemberFormState["values"],
): Promise<MemberFormState> {
  const log = await getLogger();
  if (!result.ok) {
    log.info("member.change_refused", { change: done, reason: result.reason });
    if (result.reason === "invalid") {
      const errors: MemberFormState["errors"] = {};
      for (const [field, code] of Object.entries(result.errors)) {
        errors[field] = (code && FIELD_MESSAGES[field]?.[code]) ?? "Check this answer.";
      }
      return { error: "Some details need attention.", errors, values };
    }
    if (result.reason === "stale") {
      // Show the latest record, not what was typed over the old one: the details form posts
      // every field, so saving the old values again would undo the other change. Only the
      // reason is kept.
      refresh();
      return { error: REFUSALS.stale, values: { reason: String(values?.reason ?? "") } };
    }
    return { error: REFUSALS[result.reason], values };
  }
  log.info("member.changed", { change: done, phoneHeld: result.phoneHeld === true });
  await sendAfter(result.smsId);
  // Back to the record, saying only what happened (rule 2).
  redirect(`/members/${memberId}?done=${result.phoneHeld ? "phone_held" : done}`);
}

export async function editDetailsAction(
  _previous: MemberFormState,
  form: FormData,
): Promise<MemberFormState> {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { memberId, version, reason, requestId } = await common(form);
  const fields: MemberDetailsFields = {
    fullName: text(form, "fullName"),
    noPersonalPhone: form.get("noPersonalPhone") === "on",
    phone: text(form, "phone"),
    language: text(form, "language", 4),
    departmentIds: form
      .getAll("departmentIds")
      .filter((d): d is string => typeof d === "string")
      .slice(0, 50),
  };
  const result = await editMemberDetails(await getDb(), {
    memberId,
    version,
    fields,
    reason,
    actor: { type: "STAFF", userId: staff.userId },
    requestId,
    rateLimitSecret: await rateLimitSecret(),
  });
  return answer(result, memberId, "details", { ...fields, reason });
}

export async function transferHbcAction(
  _previous: MemberFormState,
  form: FormData,
): Promise<MemberFormState> {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { memberId, version, reason, requestId } = await common(form);
  const hbcId = text(form, "hbcId", 64);
  const result = await transferMemberHbc(await getDb(), {
    memberId,
    version,
    hbcId,
    reason,
    actor: { type: "STAFF", userId: staff.userId },
    requestId,
  });
  return answer(result, memberId, "hbc", { hbcId, reason });
}

export async function changeStatusAction(
  _previous: MemberFormState,
  form: FormData,
): Promise<MemberFormState> {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { memberId, version, reason, requestId } = await common(form);
  const status = text(form, "status", 20);
  const confirmFinal = form.get("confirmFinal") === "on";
  const result = await changeMemberStatus(await getDb(), {
    memberId,
    version,
    status,
    reason,
    confirmFinal,
    actor: { type: "STAFF", userId: staff.userId },
    requestId,
  });
  return answer(result, memberId, "status", { status, reason, confirmFinal });
}

export interface PhoneChangeState {
  error?: string;
}

/** Turns a decision on a held phone change into the form's state, or goes back to the record. */
async function decided(
  result: PhoneChangeResult,
  memberId: string,
  done: "phone_approved" | "phone_rejected" | "phone_withdrawn",
): Promise<PhoneChangeState> {
  const log = await getLogger();
  if (!result.ok) {
    log.info("member.phone_change_refused", { decision: done, reason: result.reason });
    if (result.reason === "decided") refresh();
    return { error: PHONE_CHANGE_REFUSALS[result.reason] };
  }
  log.info("member.phone_change_decided", { decision: done, sms: result.smsId !== null });
  await sendAfter(result.smsId);
  redirect(`/members/${result.memberId || memberId}?done=${done}`);
}

function phoneChangeOf(form: FormData) {
  return { phoneChangeId: text(form, "phoneChangeId", 64), memberId: text(form, "memberId", 64) };
}

/**
 * A Membership Administrator, or a Super Administrator, other than whoever asked, approves a
 * held phone change (D58). The membership module refuses the requester (and so does the
 * database, EL014).
 */
export async function approvePhoneChangeAction(
  _previous: PhoneChangeState,
  form: FormData,
): Promise<PhoneChangeState> {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { phoneChangeId, memberId } = phoneChangeOf(form);
  const result = await approvePhoneChange(await getDb(), {
    phoneChangeId,
    actor: { type: "STAFF", userId: staff.userId },
    requestId: (await headers()).get("x-request-id") ?? undefined,
    rateLimitSecret: await rateLimitSecret(),
  });
  return decided(result, memberId, "phone_approved");
}

export async function rejectPhoneChangeAction(
  _previous: PhoneChangeState,
  form: FormData,
): Promise<PhoneChangeState> {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { phoneChangeId, memberId } = phoneChangeOf(form);
  const result = await rejectPhoneChange(await getDb(), {
    phoneChangeId,
    actor: { type: "STAFF", userId: staff.userId },
    requestId: (await headers()).get("x-request-id") ?? undefined,
  });
  return decided(result, memberId, "phone_rejected");
}

export async function withdrawPhoneChangeAction(
  _previous: PhoneChangeState,
  form: FormData,
): Promise<PhoneChangeState> {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { phoneChangeId, memberId } = phoneChangeOf(form);
  const result = await withdrawPhoneChange(await getDb(), {
    phoneChangeId,
    actor: { type: "STAFF", userId: staff.userId },
    requestId: (await headers()).get("x-request-id") ?? undefined,
  });
  return decided(result, memberId, "phone_withdrawn");
}
