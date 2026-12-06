import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import en from "../../messages/en.json" with { type: "json" };
import sw from "../../messages/sw.json" with { type: "json" };

for (const [locale, messages] of [
  ["en", en],
  ["sw", sw],
] as const) {
  test(`shows how to give, with the Pay Bill number, on a page of its own (${locale})`, async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([{ name: "PARAGLIDE_LOCALE", value: locale, url: baseURL! }]);
    await page.goto("/give");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(messages.give_title);
    for (const title of [
      messages.give_mpesa_title,
      messages.give_other_title,
      messages.give_impact_title,
      messages.give_thanks_title,
    ]) {
      await expect(page.getByRole("heading", { level: 2, name: title })).toBeVisible();
    }
    const main = page.getByRole("main");
    await expect(main.getByText("5175731", { exact: true })).toBeVisible();
    await expect(main.getByText("ACK EMMANUEL CHURCH KENGELENI", { exact: true })).toBeVisible();
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(pageWidth).toBeLessThanOrEqual(page.viewportSize()!.width);
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations).toEqual([]);
  });
}

test("the header leads to Give, marked as current on /give", async ({ page }) => {
  const give = page
    .getByRole("banner")
    .getByRole("link", { name: en.nav_give, exact: true })
    .filter({ visible: true });
  for (const path of ["/", "/about", "/privacy"]) {
    await page.goto(path);
    await expect(give).not.toHaveAttribute("aria-current");
  }
  await give.click();
  await expect(page).toHaveURL(/\/give$/);
  await expect(give).toHaveAttribute("aria-current", "page");
});

test("the header leaves Give off the registration, status check and vote screens, and outlines its blue pill", async ({
  page,
}) => {
  for (const path of ["/registration", "/registration/status", "/vote"]) {
    await page.goto(path);
    const banner = page.getByRole("banner");
    await expect(banner.getByRole("link", { name: en.nav_give })).toHaveCount(0);
    // The page's own button is its one solid blue pill, so the header's is outlined: Register,
    // or Vote while vote.spec.ts, running alongside, has a pilot open (#248).
    const pill = banner
      .getByRole("link", { name: new RegExp(`^(${en.nav_register}|${en.nav_vote})$`) })
      .filter({ visible: true });
    await expect(pill).toHaveCSS("background-color", "rgb(255, 255, 255)");
  }
});

test("first load stays under 200 KB with no photos", async ({ page }) => {
  const sizes: Promise<number>[] = [];
  page.on("requestfinished", (request) =>
    sizes.push(request.sizes().then((s) => s.responseBodySize + s.responseHeadersSize)),
  );
  await page.goto("/give", { waitUntil: "networkidle" });
  const total = (await Promise.all(sizes)).reduce((sum, size) => sum + size, 0);
  expect(total).toBeLessThan(200 * 1024); // NFR-2
  await expect(page.locator("main img")).toHaveCount(0);
});
