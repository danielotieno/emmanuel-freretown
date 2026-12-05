import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import en from "../../messages/en.json" with { type: "json" };

test("shows how to give, with the Pay Bill number, on a page of its own", async ({ page }) => {
  await page.goto("/give");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.give_title);
  for (const title of [
    en.give_mpesa_title,
    en.give_other_title,
    en.give_impact_title,
    en.give_thanks_title,
  ]) {
    await expect(page.getByRole("heading", { level: 2, name: title })).toBeVisible();
  }
  await expect(page.getByRole("main").getByText("5175731", { exact: true })).toBeVisible();
  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(pageWidth).toBeLessThanOrEqual(page.viewportSize()!.width);
});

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

test("the header leaves Give off the registration, status check and vote screens", async ({
  page,
}) => {
  for (const path of ["/registration", "/registration/status", "/vote"]) {
    await page.goto(path);
    await expect(page.getByRole("banner").getByRole("link", { name: en.nav_give })).toHaveCount(0);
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

test("has no WCAG 2.2 AA violations", async ({ page }) => {
  await page.goto("/give");
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(results.violations).toEqual([]);
});
