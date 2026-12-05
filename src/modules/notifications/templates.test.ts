import { describe, expect, it } from "vitest";
import type { Locale } from "../../i18n/locale";
import { m } from "../../paraglide/messages";
import { SafeError } from "../observability";
import {
  renderOtpSms,
  renderSms,
  SMS_TEMPLATES,
  type SmsTemplate,
  validateSmsParams,
} from "./templates";

/** Whether a template takes the registration's reference: the rest take nothing. */
function smsTemplateHasReference(template: SmsTemplate): boolean {
  try {
    validateSmsParams(template, { reference: "REG-7K3M9" });
    return true;
  } catch {
    return false;
  }
}

// One SMS part is 160 GSM-7 characters; anything longer is billed as two or more (and counts
// more than once against nothing: the cap counts messages). Keep every template to one part,
// in plain characters that every handset shows.
const ONE_PART = 160;
const PLAIN = /^[A-Za-z0-9 .,:'?!()/-]+$/;
// SMS come from the shared MOBILESASA sender (D43), so every text opens with the church's name,
// to identify us as the sender: the same name as the website's (`site_name`), so a rename of one
// can't leave the other behind (#65).
const from = (locale: Locale) => `${m.site_name({}, { locale })}: `;

describe("SMS templates (FR-8, NFR-5)", () => {
  for (const template of SMS_TEMPLATES) {
    for (const locale of ["en", "sw"] as const) {
      it(`${template} (${locale}) names the church, fits one plain SMS and carries only its parameters`, () => {
        const params = smsTemplateHasReference(template) ? { reference: "REG-7K3M9" } : {};
        const text = renderSms(template, params, locale);
        expect(text.length).toBeLessThanOrEqual(ONE_PART);
        expect(text).toMatch(PLAIN);
        if (smsTemplateHasReference(template)) expect(text).toContain("REG-7K3M9");
        else expect(text).not.toMatch(/REG-|[0-9]/);
        expect(text.slice(0, from(locale).length)).toBe(from(locale));
      });
    }
  }

  it("has Kiswahili text different from English for every template", () => {
    for (const template of SMS_TEMPLATES) {
      const p = smsTemplateHasReference(template) ? { reference: "REG-7K3M9" } : {};
      expect(renderSms(template, p, "sw")).not.toBe(renderSms(template, p, "en"));
    }
  });

  it("refuses any parameter on the old number's SMS (D58)", () => {
    for (const params of [{ reference: "REG-7K3M9" }, { phone: "+254700000001" }, null]) {
      expect(() => validateSmsParams("member.phone_changed", params)).toThrow(SafeError);
    }
  });

  it("refuses any parameter but a well-formed reference, naming no value", () => {
    const attempts = [
      { reference: "REG-7K3M9", fullName: "Test Person" },
      { reference: "REG-7K3M9", phone: "+254700000001" },
      { reference: "not-a-ref" },
      {},
      null,
    ];
    for (const params of attempts) {
      let error: unknown;
      try {
        validateSmsParams("registration.approved", params);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SafeError);
      expect((error as SafeError).message).not.toMatch(/Test Person|\+254/);
    }
  });
});

describe("the church's name", () => {
  // The Vicar confirmed this name against the parish's registration, for the DPIA and the
  // ODPC registration (D23, #65). Changing it should be a deliberate edit here, not a side effect.
  it.each(["en", "sw"] as const)("is the confirmed name in %s", (locale) => {
    expect(m.site_name({}, { locale })).toBe("ACK Emmanuel Freretown - Kengeleni");
  });
});

describe("renderOtpSms", () => {
  it.each(["en", "sw"] as const)("names the church and fits one plain SMS in %s", (locale) => {
    const text = renderOtpSms("482913", locale);
    expect(text).toContain("482913");
    expect(text.slice(0, from(locale).length)).toBe(from(locale));
    expect(text.length).toBeLessThanOrEqual(ONE_PART);
    expect(text).toMatch(PLAIN);
  });

  it.each(["en", "sw"] as const)(
    "ends with the line a phone fills the code in from, still in one SMS, in %s",
    (locale) => {
      const text = renderOtpSms("482913", locale, "ackemmanuelfreretown.org");
      expect(text.startsWith(renderOtpSms("482913", locale))).toBe(true);
      // The origin-bound format: the last line is `@<host> #<code>`, after an empty line.
      expect(text.endsWith("\n\n@ackemmanuelfreretown.org #482913")).toBe(true);
      expect(text.length).toBeLessThanOrEqual(ONE_PART);
    },
  );

  it("refuses a host that isn't a hostname", () => {
    for (const host of ["", "evil.example/x", "a b", "Host.Example", "-a.example", "x\n@y"]) {
      expect(() => renderOtpSms("482913", "en", host)).toThrow(SafeError);
    }
  });

  it("accepts only six digits", () => {
    for (const code of ["48291", "4829130", "48291a", ""]) {
      expect(() => renderOtpSms(code, "en")).toThrow(SafeError);
    }
  });
});
