import { describe, expect, it } from "vitest";
import { checkSelfRegistration } from "@/modules/registration";
import { EMPTY_VALUES, readValues, registrationFields, STEP_FIELDS } from "./state";

// One tick agrees to the privacy notice and to storage outside Kenya (D82, BR-15).
describe("the privacy notice's tick", () => {
  function post(entries: [string, string][]): FormData {
    const form = new FormData();
    for (const [name, value] of entries) form.append(name, value);
    return form;
  }

  it("is the only agreement the declarations step asks for", () => {
    expect(STEP_FIELDS.declarations).toEqual(["adultDeclared", "privacyAcknowledged"]);
  });

  it("records both the notice and the consent when ticked", () => {
    const fields = registrationFields(readValues(post([["privacyAcknowledged", "on"]])));
    expect(fields.privacyAcknowledged).toBe(true);
    expect(fields.transferConsent).toBe(true);
  });

  it("never reads a consent from a field of its own", () => {
    const fields = registrationFields(readValues(post([["transferConsent", "on"]])));
    expect(fields.transferConsent).toBe(false);
  });

  it("refuses a registration without it", () => {
    const checked = checkSelfRegistration(registrationFields(EMPTY_VALUES));
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.errors.privacyAcknowledged).toBe("must_accept");
      expect(checked.errors.transferConsent).toBe("must_accept");
    }
  });
});
