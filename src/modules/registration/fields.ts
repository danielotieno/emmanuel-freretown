import { readFwoNumber } from "../membership";
import { normalizeKenyanPhone } from "../verification";

/**
 * Field rules for registration forms (FR-1, BR-01, BR-06, BR-07, BR-15, BR-16). Pure functions,
 * so a form can check one step at a time and the submission checks them all again. Each returns
 * the cleaned value or an error code that the form turns into a message (rule 9).
 */

export type FieldError = "required" | "too_short" | "too_long" | "invalid" | "must_accept";
export type FieldResult<T> = { ok: true; value: T } | { ok: false; error: FieldError };

/**
 * Matches the database CHECK: 2–120 characters once trimmed, counted as Postgres counts them
 * (code points, not UTF-16 units). Inner spaces are collapsed.
 */
export function checkFullName(input: string): FieldResult<string> {
  const value = input.trim().replace(/\s+/g, " ");
  if (!value) return { ok: false, error: "required" };
  const length = [...value].length;
  if (length < 2) return { ok: false, error: "too_short" };
  if (length > 120) return { ok: false, error: "too_long" };
  return { ok: true, value };
}

/**
 * BR-01: digits only, stored without leading zeros, which don't count: "0042" is 42 (D61). No
 * length rule yet. Spaces around it are trimmed; spaces inside are an error, not removed. A new
 * member (BR-16) has none.
 */
export function checkFwoNumber(input: string, isNewMember: boolean): FieldResult<string | null> {
  if (isNewMember) return { ok: true, value: null };
  if (!input.trim()) return { ok: false, error: "required" };
  const value = readFwoNumber(input);
  return value === null ? { ok: false, error: "invalid" } : { ok: true, value };
}

/** BR-06, FR-2: a Kenyan mobile number, stored in E.164. */
export function checkPhone(input: string): FieldResult<string> {
  if (!input.trim()) return { ok: false, error: "required" };
  const value = normalizeKenyanPhone(input);
  return value ? { ok: true, value } : { ok: false, error: "invalid" };
}

/** A required tick box: the 18+ declaration, the privacy notice, the consent (BR-07, BR-15). */
export function checkAccepted(input: boolean): FieldResult<true> {
  return input ? { ok: true, value: true } : { ok: false, error: "must_accept" };
}

/**
 * The HBC (BR-04): chosen, or, for a new member only, not known yet (D49), when the Church
 * Secretary sets it with the FWO number. Whether the HBC is active is checked against the
 * database.
 */
export function checkHbc(
  hbcId: string,
  hbcUnknown: boolean,
  isNewMember: boolean,
): FieldResult<string | null> {
  if (hbcUnknown && isNewMember) return { ok: true, value: null };
  return checkChosen(hbcId);
}

/** Whether a value was chosen. Whether the HBC is active is checked against the database. */
export function checkChosen(input: string): FieldResult<string> {
  return input.trim() ? { ok: true, value: input.trim() } : { ok: false, error: "required" };
}

export interface SelfRegistrationFields {
  fullName: string;
  isNewMember: boolean;
  fwoNumber: string;
  phone: string;
  hbcId: string;
  /** D49: a new member who doesn't know their HBC yet. Ignored unless `isNewMember`. */
  hbcUnknown?: boolean;
  departmentIds: string[];
  adultDeclared: boolean;
  /**
   * One box agrees to the privacy notice, including storage outside Kenya (D82): accepted, it is
   * also the consent recorded as `transfer_consent` (BR-15).
   */
  privacyAcknowledged: boolean;
}

export interface ValidSelfRegistration {
  fullName: string;
  isNewMember: boolean;
  fwoNumber: string | null;
  phoneE164: string;
  /** Null: a new member's HBC, to be set by the Church Secretary (D49). */
  hbcId: string | null;
  departmentIds: string[];
}

export type FieldName = keyof SelfRegistrationFields;

/** Checks every field; the errors are keyed by field. */
export function checkSelfRegistration(
  fields: SelfRegistrationFields,
):
  | { ok: true; value: ValidSelfRegistration }
  | { ok: false; errors: Partial<Record<FieldName, FieldError>> } {
  const results = {
    fullName: checkFullName(fields.fullName),
    fwoNumber: checkFwoNumber(fields.fwoNumber, fields.isNewMember),
    phone: checkPhone(fields.phone),
    hbcId: checkHbc(fields.hbcId, fields.hbcUnknown ?? false, fields.isNewMember),
    adultDeclared: checkAccepted(fields.adultDeclared),
    privacyAcknowledged: checkAccepted(fields.privacyAcknowledged),
  };
  const errors: Partial<Record<FieldName, FieldError>> = {};
  for (const [name, result] of Object.entries(results)) {
    if (!result.ok) errors[name as FieldName] = result.error;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const ok = <T>(r: FieldResult<T>) => (r as { ok: true; value: T }).value;
  return {
    ok: true,
    value: {
      fullName: ok(results.fullName),
      isNewMember: fields.isNewMember,
      fwoNumber: ok(results.fwoNumber),
      phoneE164: ok(results.phone),
      hbcId: ok(results.hbcId),
      departmentIds: [...new Set(fields.departmentIds.map((d) => d.trim()).filter(Boolean))],
    },
  };
}

/**
 * The event where the officer met the member (FR-3), e.g. "Judea HBC AGM, 17 Jan 2027". Shown
 * to administrators and used to filter the review queue (FR-4). Same length rule as a name.
 */
export function checkEventLabel(input: string): FieldResult<string> {
  return checkFullName(input);
}

/**
 * How an assisted registration's details were checked (FR-3, requirements §6): the member's
 * phone was at the desk and a code was entered (`PHONE_OTP`), or it wasn't, or they have no
 * personal phone, and the officer records meeting them (`IN_PERSON`).
 */
export const ASSISTED_VERIFICATIONS = ["PHONE_OTP", "IN_PERSON"] as const;
export type AssistedVerification = (typeof ASSISTED_VERIFICATIONS)[number];

export interface AssistedRegistrationFields {
  fullName: string;
  isNewMember: boolean;
  fwoNumber: string;
  /** BR-06: the member has no phone of their own. Only an officer can record it. */
  noPersonalPhone: boolean;
  phone: string;
  hbcId: string;
  /** D49: a new member who doesn't know their HBC yet. Ignored unless `isNewMember`. */
  hbcUnknown?: boolean;
  departmentIds: string[];
  verification: string;
  eventLabel: string;
  /** The member declared they are 18 or older (BR-07). */
  adultDeclared: boolean;
  /**
   * The member agreed, verbally, to the privacy notice, including storage outside Kenya (D82):
   * accepted, it is also the consent recorded as `transfer_consent` (BR-15).
   */
  privacyAcknowledged: boolean;
  /** The officer read the details back and the member confirmed them (FR-3). */
  readBackConfirmed: boolean;
}

export interface ValidAssistedRegistration {
  fullName: string;
  isNewMember: boolean;
  fwoNumber: string | null;
  /** Null when the member has no personal phone. */
  phoneE164: string | null;
  noPersonalPhone: boolean;
  /** Null: a new member's HBC, to be set by the Church Secretary (D49). */
  hbcId: string | null;
  departmentIds: string[];
  verification: AssistedVerification;
  eventLabel: string;
}

export type AssistedFieldName = keyof AssistedRegistrationFields;

function checkVerification(
  input: string,
  noPersonalPhone: boolean,
): FieldResult<AssistedVerification> {
  if (!(ASSISTED_VERIFICATIONS as readonly string[]).includes(input)) {
    return { ok: false, error: "required" };
  }
  // Without a phone there is nothing to send a code to.
  if (noPersonalPhone && input === "PHONE_OTP") return { ok: false, error: "invalid" };
  return { ok: true, value: input as AssistedVerification };
}

/**
 * Checks every field of an assisted registration (FR-3): FR-1's fields, the verification method
 * and the event, and the officer's confirmations. A member with no personal phone has no phone
 * number, and whatever was typed in the phone field is dropped. The errors are keyed by field.
 */
export function checkAssistedRegistration(
  fields: AssistedRegistrationFields,
):
  | { ok: true; value: ValidAssistedRegistration }
  | { ok: false; errors: Partial<Record<AssistedFieldName, FieldError>> } {
  const results = {
    fullName: checkFullName(fields.fullName),
    fwoNumber: checkFwoNumber(fields.fwoNumber, fields.isNewMember),
    phone: fields.noPersonalPhone
      ? ({ ok: true, value: null } as FieldResult<string | null>)
      : checkPhone(fields.phone),
    hbcId: checkHbc(fields.hbcId, fields.hbcUnknown ?? false, fields.isNewMember),
    verification: checkVerification(fields.verification, fields.noPersonalPhone),
    eventLabel: checkEventLabel(fields.eventLabel),
    adultDeclared: checkAccepted(fields.adultDeclared),
    privacyAcknowledged: checkAccepted(fields.privacyAcknowledged),
    readBackConfirmed: checkAccepted(fields.readBackConfirmed),
  };
  const errors: Partial<Record<AssistedFieldName, FieldError>> = {};
  for (const [name, result] of Object.entries(results)) {
    if (!result.ok) errors[name as AssistedFieldName] = result.error;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const ok = <T>(r: FieldResult<T>) => (r as { ok: true; value: T }).value;
  return {
    ok: true,
    value: {
      fullName: ok(results.fullName),
      isNewMember: fields.isNewMember,
      fwoNumber: ok(results.fwoNumber),
      phoneE164: ok(results.phone),
      noPersonalPhone: fields.noPersonalPhone,
      hbcId: ok(results.hbcId),
      departmentIds: [...new Set(fields.departmentIds.map((d) => d.trim()).filter(Boolean))],
      verification: ok(results.verification),
      eventLabel: ok(results.eventLabel),
    },
  };
}

/**
 * The details a Registration Officer or administrator enters to correct a registration (FR-5,
 * #21): FR-1's details, with "No personal phone" as at the desk (BR-06). Whether the member is
 * new comes from the stored revision, never from the form: a new member's FWO number is the one
 * the Church Secretary issues (BR-16), so the form's is ignored.
 */
export interface CorrectionFields {
  fullName: string;
  fwoNumber: string;
  noPersonalPhone: boolean;
  phone: string;
  hbcId: string;
  /** D49: a new member whose HBC is still not known. Ignored unless the member is new. */
  hbcUnknown?: boolean;
  departmentIds: string[];
}

export interface ValidCorrection {
  fullName: string;
  /** Null for a new member: their number (or none yet) carries over from the stored revision. */
  fwoNumber: string | null;
  /** Null when the member has no personal phone. */
  phoneE164: string | null;
  noPersonalPhone: boolean;
  /** Null: a new member's HBC, still to be set by the Church Secretary (D49). */
  hbcId: string | null;
  departmentIds: string[];
}

export type CorrectionFieldName = keyof CorrectionFields;

/** Checks every field of a correction; the errors are keyed by field. */
export function checkCorrection(
  fields: CorrectionFields,
  isNewMember: boolean,
):
  | { ok: true; value: ValidCorrection }
  | { ok: false; errors: Partial<Record<CorrectionFieldName, FieldError>> } {
  const results = {
    fullName: checkFullName(fields.fullName),
    fwoNumber: checkFwoNumber(fields.fwoNumber, isNewMember),
    phone: fields.noPersonalPhone
      ? ({ ok: true, value: null } as FieldResult<string | null>)
      : checkPhone(fields.phone),
    hbcId: checkHbc(fields.hbcId, fields.hbcUnknown ?? false, isNewMember),
  };
  const errors: Partial<Record<CorrectionFieldName, FieldError>> = {};
  for (const [name, result] of Object.entries(results)) {
    if (!result.ok) errors[name as CorrectionFieldName] = result.error;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const ok = <T>(r: FieldResult<T>) => (r as { ok: true; value: T }).value;
  return {
    ok: true,
    value: {
      fullName: ok(results.fullName),
      fwoNumber: ok(results.fwoNumber),
      phoneE164: ok(results.phone),
      noPersonalPhone: fields.noPersonalPhone,
      hbcId: ok(results.hbcId),
      departmentIds: [...new Set(fields.departmentIds.map((d) => d.trim()).filter(Boolean))],
    },
  };
}

/**
 * An administrator's reason for rejecting or asking for a correction (FR-4): required, trimmed,
 * at least 3 characters and at most 500. Staff see it; members never do.
 */
export function checkReason(input: string): FieldResult<string> {
  const value = input.trim();
  if (!value) return { ok: false, error: "required" };
  if (value.length < 3) return { ok: false, error: "too_short" };
  if (value.length > 500) return { ok: false, error: "too_long" };
  return { ok: true, value };
}
