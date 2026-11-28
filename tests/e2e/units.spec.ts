import { test } from "@playwright/test";
import {
  ADMIN,
  asOwner,
  createMember,
  disableCreatedStaff,
  expect,
  expectNoAxeViolations,
  preparePage,
  randomDigits,
  signIn,
} from "./staff-helpers";

// HBCs and departments (issue #23, FR-9): a Membership Administrator renames, moves and
// deactivates a department, and sees how many members each unit has; nobody adds one, because the
// parish's HBCs and departments are fixed; a Registration Officer can't open the page. The
// department is synthetic, made and removed by the owner so a long-lived dev database doesn't
// collect them (the application itself never adds or deletes a unit).
//
// Chromium only, like the other staff journeys: admin.localhost resolves in Chromium alone.

test.describe.configure({ timeout: 180_000 });

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "admin.localhost resolves in Chromium only");
  await preparePage(page, context);
});

const created: string[] = [];

test.afterAll(async () => {
  await disableCreatedStaff();
  if (created.length) {
    await asOwner("DELETE FROM department WHERE name = ANY($1)", [created]);
  }
});

test("an administrator renames, moves and deactivates a department (FR-9)", async ({ page }) => {
  const name = `E2E Ministry ${randomDigits(6)}`;
  const renamed = `${name} Renamed`;
  created.push(name, renamed);
  await asOwner(
    "INSERT INTO department (name, sort_order) SELECT $1, max(sort_order) + 1 FROM department",
    [name],
  );
  await signIn(page, ["MEMBERSHIP_ADMIN"], "E2E Units Administrator");
  await page.getByRole("link", { name: "HBCs and departments" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "HBCs and departments" })).toBeVisible();
  await expectNoAxeViolations(page);

  const departments = page.getByRole("region", { name: "Departments" });
  const row = departments.getByRole("listitem").filter({ hasText: name });
  await expect(row).toBeVisible();
  await expect(row).toContainText("0 active members");
  // The list is fixed: there is nothing to add a unit with.
  await expect(page.getByRole("button", { name: "Add" })).toHaveCount(0);
  await expect(page.getByLabel(/Add a new/)).toHaveCount(0);

  // An HBC with members links to them in the member records, filtered to that HBC.
  await createMember(`Units Member ${randomDigits(6)}`);
  await page.reload();
  const judea = page
    .getByRole("region", { name: "HBCs" })
    .getByRole("listitem")
    .filter({ hasText: "Judea" });
  await judea.getByRole("link", { name: /active members? of Judea/ }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Members: Judea" })).toBeVisible();
  await page.goBack();

  await row.locator("summary").click();
  await row.getByLabel("New name").fill(renamed);
  await row.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(page.getByText(/^Renamed\./)).toBeVisible();
  const renamedRow = departments.getByRole("listitem").filter({ hasText: renamed });

  await renamedRow.getByRole("button", { name: `Move up ${renamed}` }).click();
  await expect(page.getByText(/^Moved\./)).toBeVisible();
  // No longer last: something follows it.
  await expect(departments.getByRole("listitem").last()).not.toContainText(renamed);

  await renamedRow.getByRole("button", { name: `Deactivate ${renamed}` }).click();
  await expect(page.getByText(/^Deactivated\./)).toBeVisible();
  await expect(renamedRow).toContainText("Inactive");
  await expect(renamedRow.getByRole("button", { name: `Reactivate ${renamed}` })).toBeVisible();
  await expectNoAxeViolations(page);
});

test("a Registration Officer can't manage HBCs and departments (requirements §3)", async ({
  page,
}) => {
  await signIn(page, ["REGISTRATION_OFFICER"], "E2E Officer");
  await expect(page.getByRole("link", { name: "HBCs and departments" })).toHaveCount(0);
  expect((await page.goto(`${ADMIN}/units`))?.status()).toBe(404);
});
