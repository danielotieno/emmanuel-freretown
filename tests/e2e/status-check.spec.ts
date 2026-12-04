import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request } from "@playwright/test";
import en from "../../messages/en.json" with { type: "json" };
import { waitForStillness } from "./motion";
import { sendClientIp } from "./client-ip";
import { asOwner } from "./staff-helpers";

// The status-check journey (issue #20, FR-7, D24, D48) on all four viewports. The server runs in
// test mode (E2E_TEST_MODE): no SMS is sent and the code is always 000000. Turnstile uses
// Cloudflare's always-pass test keys. Every test uses its own synthetic phone and IP.

test.describe.configure({ timeout: 120_000 });

const PAGE_WEIGHT_BUDGET_BYTES = 200 * 1024; // NFR-2
const TEST_CODE = "000000";

function randomDigits(count: number): string {
  return Array.from({ length: count }, () => Math.floor(Math.random() * 10)).join("");
}

test.beforeEach(async ({ page, context }) => {
  await sendClientIp(page, /^http:\/\/localhost(:\d+)?\//);
  await context.addCookies([{ name: "PARAGLIDE_LOCALE", value: "en", url: "http://localhost" }]);
});

async function waitForTurnstile(page: Page) {
  await expect(page.locator('input[name="cf-turnstile-response"]')).toHaveValue(/.+/, {
    timeout: 15_000,
  });
}

/** Self-registers a synthetic member and returns their phone and reference. */
async function register(page: Page) {
  const phone = `07${randomDigits(8)}`;
  const next = () => page.getByRole("button", { name: en.reg_continue }).click();
  await page.goto("/registration");
  await page.getByLabel(en.reg_name_label).fill("Test Status Person");
  await next();
  await page.getByLabel(en.reg_fwo_label).fill(`8${randomDigits(5)}`);
  await next();
  await page.getByLabel(en.reg_hbc_label).selectOption({ label: "Galilaya" });
  await next();
  await next();
  await page.getByLabel(en.reg_phone_label).fill(phone);
  await next();
  await page.getByLabel(en.reg_adult_label).check();
  await page.getByLabel(en.reg_privacy_label).check();
  await page.getByLabel(en.reg_consent_label).check();
  await next();
  await waitForTurnstile(page);
  await page.getByRole("button", { name: en.reg_send_code }).click();
  await page.getByLabel(en.reg_code_label).fill(TEST_CODE);
  await page.getByRole("button", { name: en.reg_verify }).click();
  const reference = page.getByText(/^REG-[2-9A-HJ-NP-Z]{5}$/);
  await expect(reference).toBeVisible({ timeout: 30_000 });
  return { phone, reference: (await reference.textContent())!.trim() };
}

/**
 * Ends the 60-second wait FR-2 puts between two codes to one phone, without sleeping through it
 * (#196): moves the phone's last code back a minute in its resend limit, as the database owner.
 * The limit's key is its scope and an HMAC of the phone with the server's RATE_LIMIT_SECRET,
 * which `pnpm start` reads from .dev.vars too (rate-limit.ts). The resend limit itself is
 * covered by the integration tests (rate-limit.test.ts).
 */
async function letAMinutePass(phone: string) {
  const secret = parseEnv(readFileSync(".dev.vars", "utf8")).RATE_LIMIT_SECRET;
  if (!secret) throw new Error("RATE_LIMIT_SECRET is not set in .dev.vars");
  const phoneE164 = `+254${phone.slice(1)}`;
  const key = `otp:phone:resend:${createHmac("sha256", secret).update(phoneE164).digest("hex")}`;
  const moved = await asOwner(
    `UPDATE rate_limit_bucket SET window_start = window_start - interval '1 minute' WHERE key = $1`,
    [key],
  );
  expect(moved, "the code registering sent is counted against this phone").toBe(1);
}

/** Runs the status check up to its answer. */
async function check(page: Page, phone: string, key: string) {
  await page.goto("/registration/status");
  await page.getByLabel(en.status_phone_label).fill(phone);
  await page.getByLabel(en.status_key_label).fill(key);
  await page.getByRole("button", { name: en.reg_continue }).click();
  await expect(page.getByRole("heading", { name: en.status_review_title })).toBeVisible();
  await waitForTurnstile(page);
  await page.getByRole("button", { name: en.reg_send_code }).click();
  await page.getByLabel(en.reg_code_label).fill(TEST_CODE);
  await page.getByRole("button", { name: en.status_check }).click();
}

test("shows a member's own registration after the code: status, name, HBC (FR-7, D48)", async ({
  page,
}) => {
  const { phone, reference } = await register(page);
  // Registering just sent this phone a code; FR-2 allows the next one after 60 seconds, so a
  // member checking straight away is asked to wait. Let the minute pass, as it would for them.
  await letAMinutePass(phone);
  // From the registration page's link, as a member who is unsure would.
  await page.goto("/registration");
  await page.getByRole("link", { name: en.reg_check_first_link }).click();
  await expect(page).toHaveURL(/\/registration\/status$/);

  await check(page, phone, reference.toLowerCase());
  await expect(page.getByRole("heading", { name: en.status_received_title })).toBeVisible({
    timeout: 30_000,
  });
  // The answer opens with the green banner (FR-7, D70).
  await expect(page.getByRole("heading", { name: en.status_found_banner })).toBeVisible();
  await expect(page.getByText(en.status_not_found_banner)).toHaveCount(0);
  await expect(page.getByText("Test Status Person")).toBeVisible();
  await expect(page.getByText("Galilaya")).toBeVisible();
  await expect(page.getByText(en.status_wrong_note)).toBeVisible();
  // Nothing typed is in the URL (rule 2).
  expect(page.url()).not.toContain(phone);
  expect(page.url()).not.toContain(reference);
});

test("gives a non-match the one same answer, with a link to register (rule 3)", async ({
  page,
}) => {
  await check(page, `07${randomDigits(8)}`, `7${randomDigits(6)}`);
  await expect(page.getByRole("heading", { name: en.status_not_found })).toBeVisible({
    timeout: 30_000,
  });
  // The answer opens with the red banner (FR-7, D70), and never the green one.
  await expect(page.getByRole("heading", { name: en.status_not_found_banner })).toBeVisible();
  await expect(page.getByText(en.status_found_banner)).toHaveCount(0);
  await expect(page.getByRole("link", { name: en.status_register_link })).toHaveAttribute(
    "href",
    "/registration",
  );
  await expect(page.getByText(en.status_name_label)).toHaveCount(0);
});

test("asks again for a number that is neither an FWO nor a reference", async ({ page }) => {
  await page.goto("/registration/status");
  await page.getByLabel(en.status_phone_label).fill("0712");
  await page.getByLabel(en.status_key_label).fill("12a");
  await page.getByRole("button", { name: en.reg_continue }).click();
  await expect(page.getByText(en.err_phone_invalid)).toBeVisible();
  await expect(page.getByText(en.status_key_invalid)).toBeVisible();
  await expect(page.getByLabel(en.status_key_label)).toHaveValue("12a");
});

test("is sent with Cache-Control: no-store", async ({ request }) => {
  const response = await request.get("/registration/status");
  expect(response.headers()["cache-control"]).toContain("no-store");
});

test("has no WCAG 2.2 AA violations on the first step, the review and the answer", async ({
  page,
}) => {
  const scan = async () => {
    await waitForStillness(page);
    return new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .exclude("iframe")
      .analyze();
  };
  await page.goto("/registration/status");
  expect((await scan()).violations).toEqual([]);
  await page.getByLabel(en.status_phone_label).fill(`07${randomDigits(8)}`);
  await page.getByLabel(en.status_key_label).fill("42");
  await page.getByRole("button", { name: en.reg_continue }).click();
  await expect(page.getByRole("heading", { name: en.status_review_title })).toBeVisible();
  expect((await scan()).violations).toEqual([]);
  // The red banner's colours, on the answer every non-match gets.
  await waitForTurnstile(page);
  await page.getByRole("button", { name: en.reg_send_code }).click();
  await page.getByLabel(en.reg_code_label).fill(TEST_CODE);
  await page.getByRole("button", { name: en.status_check }).click();
  await expect(page.getByRole("heading", { name: en.status_not_found_banner })).toBeVisible({
    timeout: 30_000,
  });
  expect((await scan()).violations).toEqual([]);
});

test("first load stays under 200 KB, and Turnstile loads only at the code step", async ({
  page,
}) => {
  let firstLoad = 0;
  let turnstileOnFirstLoad = 0;
  const pending: Promise<void>[] = [];
  const count = (request: Request) => {
    if (request.url().startsWith("https://challenges.cloudflare.com/")) turnstileOnFirstLoad++;
    pending.push(
      request.sizes().then((s) => {
        firstLoad += s.responseBodySize + s.responseHeadersSize;
      }),
    );
  };
  page.on("requestfinished", count);
  await page.goto("/registration/status", { waitUntil: "networkidle" });
  await Promise.all(pending);
  page.off("requestfinished", count);
  expect(firstLoad).toBeLessThan(PAGE_WEIGHT_BUDGET_BYTES);
  expect(turnstileOnFirstLoad).toBe(0);
});
