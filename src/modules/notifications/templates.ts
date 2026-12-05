import { z } from "zod";
import type { Locale } from "../../i18n/locale";
import { m } from "../../paraglide/messages";
import { SafeError } from "../observability";

/** A registration reference, e.g. REG-7K3M9 (the CHECK on registration.reference). */
const reference = z.string().regex(/^REG-[2-9A-HJ-NP-Z]{5}$/);
const referenceOnly = z.strictObject({ reference });
const none = z.strictObject({});

/**
 * The SMS templates (FR-8, BR-16), each with the only parameters it may carry: the reference,
 * or nothing. SMS text contains nothing beyond the reference and status, and never a name, FWO
 * number or department. Text lives in messages/en.json and messages/sw.json (rule 9, NFR-5). Every
 * text opens with the church's name (the website's `site_name`) and a colon: SMS come from the
 * shared MOBILESASA sender (D43), so the opening words identify the church as the sender. They
 * don't prove it: anyone can send any text from a shared sender. Only our own sender ID would.
 */
const TEMPLATES = {
  "registration.submitted": {
    params: referenceOnly,
    render: (p: { reference: string }, locale: Locale) =>
      m.sms_registration_submitted(p, { locale }),
  },
  "registration.submitted_new_member": {
    params: referenceOnly,
    render: (p: { reference: string }, locale: Locale) =>
      m.sms_registration_submitted_new_member(p, { locale }),
  },
  "registration.correction_requested": {
    params: referenceOnly,
    render: (p: { reference: string }, locale: Locale) =>
      m.sms_registration_correction_requested(p, { locale }),
  },
  "registration.approved": {
    params: referenceOnly,
    render: (p: { reference: string }, locale: Locale) =>
      m.sms_registration_approved(p, { locale }),
  },
  /**
   * D58 (#139): to the old number whenever a member's phone changes. It names no one: whoever
   * has the old number now may not be the member.
   */
  "member.phone_changed": {
    params: none,
    render: (_p: Record<string, never>, locale: Locale) =>
      m.sms_member_phone_changed({}, { locale }),
  },
} as const;

export type SmsTemplate = keyof typeof TEMPLATES;
export const SMS_TEMPLATES = Object.keys(TEMPLATES) as SmsTemplate[];
export type SmsParams = { reference: string } | Record<string, never>;

export function isSmsTemplate(value: string): value is SmsTemplate {
  return Object.hasOwn(TEMPLATES, value);
}

/**
 * Checks a template's parameters: exactly the ones it takes, well formed. Throws a SafeError
 * that names the template, never the values.
 */
export function validateSmsParams(template: SmsTemplate, params: unknown): SmsParams {
  const parsed = TEMPLATES[template].params.safeParse(params);
  if (!parsed.success) {
    throw new SafeError("invalid_sms_params", `Invalid parameters for SMS template ${template}`);
  }
  return parsed.data;
}

/** The text of an outbox SMS in the member's language. */
export function renderSms(template: SmsTemplate, params: unknown, locale: Locale): string {
  const render = TEMPLATES[template].render as (p: SmsParams, locale: Locale) => string;
  return render(validateSmsParams(template, params), locale);
}

/** Whether a template carries the registration's reference (the rest carry nothing). */
export function smsTemplateHasReference(template: SmsTemplate): boolean {
  return TEMPLATES[template].params === referenceOnly;
}

/**
 * The text of an OTP SMS. OTP codes never go through the outbox: the outbox keeps its
 * parameters in the database, and codes are stored only as a hash (rule 8). With `webOtpHost`,
 * the hostname of the public page the member will type the code into, the text ends with the
 * line that lets their phone fill it in.
 */
export function renderOtpSms(code: string, locale: Locale, webOtpHost?: string): string {
  if (!/^[0-9]{6}$/.test(code)) {
    throw new SafeError("invalid_otp_code", "An OTP code is six digits");
  }
  const text = m.sms_otp_code({ code }, { locale });
  if (webOtpHost === undefined) return text;
  if (!WEB_OTP_HOST.test(webOtpHost)) {
    throw new SafeError("invalid_otp_host", "The page's hostname is not a hostname");
  }
  return `${text}\n\n@${webOtpHost} #${code}`;
}

/**
 * A hostname as the last line of an OTP SMS names it: lowercase letters, digits, dots and
 * hyphens. The line `@<host> #<code>` is the origin-bound format phones read to offer the code
 * to the page at that host and to no other (Chrome's WebOTP on Android, Safari's keyboard on
 * iPhone), so the member doesn't type it. The English and Kiswahili texts with it stay inside
 * one 160-character SMS on the production host.
 */
const WEB_OTP_HOST = /^[a-z0-9](?:[a-z0-9.-]{0,78}[a-z0-9])?$/;
