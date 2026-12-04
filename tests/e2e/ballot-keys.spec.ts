import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { writeBallotExport } from "../../src/modules/elections/ballot-export";
import { encryptBallot } from "../../src/modules/elections/online-ballot";

// The offline ballot key tool (ADR 0004 §3, #227), opened from disk as the keyholders open it,
// in a real browser, under its own Content-Security-Policy. It makes a key pair, saves the key
// file, checks the written passphrase, then counts ballots that the module's own encryptBallot
// sealed to the public key it showed. Synthetic ids and names only.

const TOOL = pathToFileURL(join(process.cwd(), "tools/ballot-keys/index.html")).href;
const ELECTION = "e2e00000-0000-4000-8000-0000000000a1";
const CHAIR = "e2e00000-0000-4000-8000-0000000000b1";
const AMANI = "e2e00000-0000-4000-8000-0000000000c1";
const BAHATI = "e2e00000-0000-4000-8000-0000000000c2";

test.describe.configure({ timeout: 120_000 });
// The page is the same everywhere: once in Chromium (laptop) and once in WebKit (Safari's engine,
// the iPhone project) is enough.
test.beforeEach(({}, testInfo) => {
  test.skip(!["laptop-1280", "iphone-375"].includes(testInfo.project.name), "one per engine");
});

test("makes a key pair, then counts ballots sealed to it, with nothing outside the page", async ({
  page,
}, testInfo) => {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(error.message));
  const requests: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith("file:") && !request.url().startsWith("blob:")) {
      requests.push(request.url());
    }
  });

  await page.goto(TOOL);
  await expect(page.getByRole("heading", { level: 1, name: "Ballot keys" })).toBeVisible();

  // Make the key pair.
  await page.getByRole("button", { name: "Make a key pair" }).click();
  await expect(page.locator("#made")).toBeVisible({ timeout: 60_000 });
  const publicKeyHex = (await page.locator("#public-key").innerText()).replace(/\s+/g, "");
  expect(publicKeyHex).toMatch(/^04[0-9a-f]{128}$/);
  await expect(page.locator("#fingerprint")).toHaveText(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  const fingerprint = await page.locator("#fingerprint").innerText();
  const passphrase = await page.locator("#passphrase").innerText();
  expect(passphrase.split(" ")).toHaveLength(6);

  // Save the key file to "the USB stick".
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save the key file" }).click();
  const keyPath = testInfo.outputPath("ballot-key.json");
  await (await download).saveAs(keyPath);
  expect(JSON.parse(readFileSync(keyPath, "utf8"))).toMatchObject({
    format: "ack-ballot-key/1",
    publicKey: publicKeyHex,
    kdf: { iterations: 600_000 },
  });

  // Shown once: hidden, it is gone from the page. Then the written words are checked.
  await page.getByRole("button", { name: "I've written it down: hide it" }).click();
  await expect(page.locator("#passphrase-box")).toBeHidden();
  await expect(page.getByText(passphrase)).toHaveCount(0);
  await page.getByLabel("The key file saved on the USB stick").setInputFiles(keyPath);
  await page.getByLabel("Type the six words from the paper").fill(`${passphrase} wrong`);
  await page.getByRole("button", { name: "Check the key file and passphrase" }).click();
  await expect(page.locator("#check-result")).toContainText("doesn't open", { timeout: 30_000 });
  await page.getByLabel("Type the six words from the paper").fill(passphrase.toUpperCase());
  await page.getByRole("button", { name: "Check the key file and passphrase" }).click();
  await expect(page.locator("#check-result")).toHaveText(/^Correct/, { timeout: 30_000 });
  // Checked, the words are cleared from the screen.
  await expect(page.getByLabel("Type the six words from the paper")).toHaveValue("");

  // The printed key file wraps inside the page: every character is on the paper.
  await page.emulateMedia({ media: "print" });
  await page.evaluate(() => (document.body.dataset.print = "key"));
  const printed = page.locator("#printed-key");
  await expect(printed).toBeVisible();
  expect(await printed.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  expect(await printed.innerText()).toContain(publicKeyHex);
  await page.evaluate(() => delete document.body.dataset.print);
  // A print from the browser's menu never shows the passphrase boxes.
  await expect(page.locator("#check-box")).toBeHidden();
  await page.emulateMedia({ media: "screen" });

  // Ballots sealed to that key, as /vote seals them, exported as the staff portal will.
  const publicKey = Uint8Array.from(publicKeyHex.match(/../g)!, (h) => parseInt(h, 16));
  const choices = [AMANI, AMANI, BAHATI, null];
  const ballots = await Promise.all(
    choices.map((candidateId) =>
      encryptBallot(publicKey, ELECTION, [{ positionId: CHAIR, candidateId }]),
    ),
  );
  const exportPath = testInfo.outputPath("ballot-export.json");
  writeFileSync(
    exportPath,
    writeBallotExport({
      electionId: ELECTION,
      title: "E2E pilot election",
      publicKey,
      positions: [
        {
          id: CHAIR,
          title: "Chairperson",
          candidates: [
            { id: AMANI, name: "Amani Test" },
            { id: BAHATI, name: "Bahati Test" },
          ],
        },
      ],
      onlineParticipation: ballots.length,
      ballots: [...ballots, ballots[0]!],
    }),
  );

  await page.getByLabel("Key file", { exact: true }).setInputFiles(keyPath);
  await page.getByLabel("Ballot export from the staff portal").setInputFiles(exportPath);
  await page.getByLabel("Passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Count the ballots" }).click();
  await expect(page.locator("#tally")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("#tally-title")).toHaveText("E2E pilot election");
  // The sheet names the key that opened the ballots, as the portal shows it.
  await expect(page.locator("#tally-fingerprint")).toHaveText(fingerprint);
  const rows = page.locator("#tally-positions tr");
  await expect(rows).toHaveText([
    "CandidateVotes",
    "Amani Test3",
    "Bahati Test1",
    "Abstentions1",
    "Total5",
  ]);
  // The copy is a red flag, and so is the one ballot more than online participation.
  await expect(page.locator("#tally-flags li")).toHaveText([
    "5 ballot(s) in the export, but 4 member(s) voted online",
    "1 ballot(s) identical to another",
  ]);

  await expect(page.locator("main")).toBeVisible();
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axe.violations).toEqual([]);

  // No CSP report, no script error, and nothing asked of the network.
  expect(problems).toEqual([]);
  expect(requests).toEqual([]);
});
