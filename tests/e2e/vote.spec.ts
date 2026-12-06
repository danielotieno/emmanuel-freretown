import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request } from "@playwright/test";
import { Client } from "pg";
import en from "../../messages/en.json" with { type: "json" };
import { decryptBallot } from "../../src/modules/elections/online-ballot";
import { sendClientIp } from "./client-ip";
import { waitForStillness } from "./motion";
import { randomDigits } from "./staff-helpers";

// Online voting at /vote (#34, D27, D57, ADR 0004) on all four viewports. The server runs in
// test mode (E2E_TEST_MODE): no SMS is sent and the code is always 000000; Turnstile uses
// Cloudflare's always-pass test keys. Each viewport votes in its own synthetic pilot election,
// whose id and public key are pinned for local runs in wrangler.jsonc's top-level vars (ADR 0004
// §1); its private key is below, so the test opens the ballot it cast. Synthetic members only,
// set up and removed with the owner's credentials. The tests of one viewport share its election,
// so they run in order.

test.describe.configure({ mode: "serial", timeout: 180_000 });

const PAGE_WEIGHT_BUDGET_BYTES = 200 * 1024; // rule 10
const TEST_CODE = "000000";

/** Pinned in wrangler.jsonc, one per viewport, so parallel viewports never share an election. */
const ELECTION_IDS: Record<string, string> = {
  "android-360": "e2e00000-0000-4000-8000-000000000001",
  "iphone-375": "e2e00000-0000-4000-8000-000000000002",
  "tablet-768": "e2e00000-0000-4000-8000-000000000003",
  "laptop-1280": "e2e00000-0000-4000-8000-000000000004",
};
/** The synthetic key pair whose public half is pinned: nobody's real key. */
const PUBLIC_KEY =
  "04ebad87f744f00863951b8ad7a06ab418702ee4df4864a9091bd2486352feac154c3462fce10444071bc7a159aaea7c7a5e3f307e155d76cd16fccf40d2cece17";
const PRIVATE_JWK = {
  kty: "EC",
  crv: "P-256",
  d: "4WQ5JqkQr5DNG9v_PJE0lpuwMFvJKHFYZ0zO5eCY5Hc",
  x: "662H90TwCGOVG4rXoGq0GHAu5N9IZKkJG9JIY1L-rBU",
  y: "TDRi_OEERAcbx6FZqup8el4_MH4VXXbNFvzPQNLOzhc",
};

try {
  process.loadEnvFile(".env");
} catch {
  // CI sets DATABASE_URL directly.
}

async function asOwner<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

interface Person {
  id: string;
  name: string;
  fwo: string;
  /** As a member types it: 07… */
  phone: string;
}

interface Setup {
  electionId: string;
  title: string;
  chair: [Person, Person];
  treasurer: [Person, Person];
  voter: Person;
  members: string[];
}

let setup: Setup;

async function removeElection(electionId: string, members: string[] = []) {
  await asOwner(async (client) => {
    for (const table of [
      "ballot_cast",
      "ballot",
      "pilot_paper_checkin",
      "voter_participation",
      "electorate_entry",
      "election_list_check",
      "candidate",
      "position",
    ]) {
      await client.query(`DELETE FROM ${table} WHERE election_id = $1`, [electionId]);
    }
    await client.query("DELETE FROM election WHERE id = $1", [electionId]);
    if (members.length > 0) {
      // Another spec's election, frozen while these members existed, lists them in its
      // electorate too (specs run in parallel on the same HBC): take them out of it first.
      await client.query("DELETE FROM electorate_entry WHERE member_id = ANY($1)", [members]);
      await client.query("DELETE FROM member_hbc_assignment WHERE member_id = ANY($1)", [members]);
      await client.query("DELETE FROM member WHERE id = ANY($1)", [members]);
    }
    await client.query(
      `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
        WHERE entity_id = $1 AND redacted_at IS NULL`,
      [electionId],
    );
  });
}

/**
 * A pilot for Jerusalem HBC with voting open and the pinned key: Chairperson and Treasurer each
 * contested by two, and a voter with a phone of their own. The triggers run the lifecycle and
 * freeze the electorate as for any election.
 */
async function pilotWithVotingOpen(electionId: string): Promise<Setup> {
  await removeElection(electionId);
  const tag = randomDigits(6);
  return asOwner(async (client) => {
    await client.query("BEGIN");
    const members: string[] = [];
    const person = async (name: string, n: number): Promise<Person> => {
      const fwo = `7${tag}${n}`;
      const local = `07${randomDigits(8)}`;
      const { rows } = await client.query<{ id: string }>(
        `WITH m AS (
           INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
           VALUES ($1, $2, $3, 'en', now() - interval '1 day') RETURNING id)
         INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
         SELECT m.id, (SELECT id FROM hbc WHERE name = 'Jerusalem'), now() - interval '1 day'
           FROM m RETURNING member_id AS id`,
        [fwo, name, `+254${local.slice(1)}`],
      );
      members.push(rows[0]!.id);
      return { id: rows[0]!.id, name, fwo, phone: local };
    };
    const chair: [Person, Person] = [
      await person(`Vote Candidate ${tag} Amani`, 1),
      await person(`Vote Candidate ${tag} Baraka`, 2),
    ];
    const treasurer: [Person, Person] = [
      await person(`Vote Candidate ${tag} Chiku`, 3),
      await person(`Vote Candidate ${tag} Dalmas`, 4),
    ];
    const voter = await person(`Vote Voter ${tag} Esther`, 5);

    const title = `E2E vote ${tag}`;
    await client.query(
      `INSERT INTO election (id, is_pilot, title, scope_type, hbc_id, created_by_user_id,
                             voting_opens_at, voting_closes_at)
       VALUES ($1, true, $2, 'HBC', (SELECT id FROM hbc WHERE name = 'Jerusalem'), 'e2e',
               now() - interval '1 hour', now() + interval '2 hours')`,
      [electionId, title],
    );
    const position = async (name: string, order: number) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO position (election_id, title, sort_order) VALUES ($1, $2, $3) RETURNING id`,
          [electionId, name, order],
        )
      ).rows[0]!.id;
    const chairId = await position("Chairperson", 1);
    const treasurerId = await position("Treasurer", 2);
    await client.query(`UPDATE election SET status = 'NOMINATIONS_OPEN' WHERE id = $1`, [
      electionId,
    ]);
    for (const [positionId, candidates] of [
      [chairId, chair],
      [treasurerId, treasurer],
    ] as const) {
      for (const candidate of candidates) {
        await client.query(
          `INSERT INTO candidate (position_id, election_id, member_id, source,
                                  nominated_by_member_id, seconded_by_member_id, status,
                                  entered_by_user_id)
           VALUES ($1, $2, $3, 'PRE', $4, $4, 'ACCEPTED', 'e2e')`,
          [positionId, electionId, candidate.id, voter.id],
        );
      }
    }
    // D58: the HBC's list is checked before nominations close (#139). A synthetic signer.
    await client.query(
      `INSERT INTO election_list_check (election_id, signer_name, signer_role, signed_on,
                                        recorded_by_user_id)
       VALUES ($1, 'Test Signer', 'HBC_CHAIR', (now() AT TIME ZONE 'Africa/Nairobi')::date, 'e2e')`,
      [electionId],
    );
    await client.query(`UPDATE election SET status = 'NOMINATIONS_CLOSED' WHERE id = $1`, [
      electionId,
    ]);
    await client.query(`UPDATE election SET public_key = $2 WHERE id = $1`, [
      electionId,
      Buffer.from(PUBLIC_KEY, "hex"),
    ]);
    await client.query(
      `UPDATE election SET key_confirmed_by_user_id = 'e2e', key_confirmed_at = now() WHERE id = $1`,
      [electionId],
    );
    await client.query(`UPDATE election SET status = 'VOTING_OPEN' WHERE id = $1`, [electionId]);
    await client.query("COMMIT");
    return { electionId, title, chair, treasurer, voter, members };
  });
}

test.beforeAll(async ({}, testInfo) => {
  setup = await pilotWithVotingOpen(ELECTION_IDS[testInfo.project.name]!);
});

test.afterAll(async () => {
  if (setup) await removeElection(setup.electionId, setup.members);
});

test.beforeEach(async ({ page, context }) => {
  await sendClientIp(page, /^http:\/\/localhost(:\d+)?\//);
  await context.addCookies([{ name: "PARAGLIDE_LOCALE", value: "en", url: "http://localhost" }]);
});

async function scan(page: Page) {
  await waitForStillness(page);
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude("iframe")
    .analyze();
  expect(result.violations).toEqual([]);
}

/** FWO number, phone and declaration, then a code: up to the member's elections. */
async function signIn(page: Page, person: Pick<Person, "fwo" | "phone">, options = { axe: false }) {
  await page.goto("/vote");
  if (options.axe) await scan(page);
  await page.getByLabel(en.vote_phone_label).fill(person.phone);
  await page.getByLabel(en.vote_fwo_label).fill(person.fwo);
  await page.getByLabel(en.vote_declare_label).check();
  await page.getByRole("button", { name: en.reg_continue }).click();
  await expect(page.getByRole("heading", { name: en.vote_review_title })).toBeVisible();
  if (options.axe) await scan(page);
  await expect(page.locator('input[name="cf-turnstile-response"]')).toHaveValue(/.+/, {
    timeout: 15_000,
  });
  await page.getByRole("button", { name: en.reg_send_code }).click();
  await page.getByLabel(en.reg_code_label).fill(TEST_CODE);
  await page.getByRole("button", { name: en.vote_show_elections }).click();
}

test("a member votes in an open election, and the ballot opens to their choices (D57, ADR 0004)", async ({
  page,
}) => {
  const { voter, chair, treasurer, title } = setup;
  await signIn(page, voter, { axe: true });

  await expect(page.getByRole("heading", { name: en.vote_list_title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(`Voting as ${voter.name}`)).toBeVisible();
  const card = page.getByRole("listitem").filter({ hasText: title });
  await expect(card.getByText(en.vote_status_open)).toBeVisible();
  await expect(card.getByText(en.vote_pilot_note)).toBeVisible();
  await scan(page);

  // One position to a screen; Next needs a choice.
  await card.getByRole("button", { name: new RegExp(`^${en.vote_start}`) }).click();
  await expect(page.getByRole("heading", { name: "Chairperson" })).toBeVisible();
  await page.getByRole("button", { name: en.vote_next }).click();
  await expect(page.getByText(en.vote_err_choose)).toBeVisible();
  await page.getByLabel(chair[1].name).check();
  await scan(page);
  await page.getByRole("button", { name: en.vote_next }).click();

  await expect(page.getByRole("heading", { name: "Treasurer" })).toBeVisible();
  await page.getByLabel(treasurer[0].name).check();
  await page.getByRole("button", { name: en.vote_next }).click();

  // The check screen; a choice changed on the way back is kept.
  await expect(page.getByRole("heading", { name: en.vote_check_title })).toBeVisible();
  await page.getByRole("button", { name: `${en.vote_change}: Treasurer` }).click();
  await page.getByLabel(en.vote_abstain).check();
  await page.getByRole("button", { name: en.vote_next }).click();
  await expect(page.getByRole("heading", { name: en.vote_check_title })).toBeVisible();
  await expect(page.getByText(chair[1].name)).toBeVisible();
  await expect(page.getByText(en.vote_blank)).toBeVisible();
  await scan(page);
  await page.getByRole("button", { name: en.vote_submit }).click();

  await expect(page.getByRole("heading", { name: new RegExp(en.vote_done_title) })).toBeVisible({
    timeout: 30_000,
  });
  await expect(card.getByText(en.vote_status_voted)).toBeVisible();
  await expect(card.getByRole("button", { name: new RegExp(`^${en.vote_start}`) })).toHaveCount(0);
  await scan(page);
  // Nothing typed is in the URL (rule 2).
  expect(page.url()).not.toContain(voter.fwo);
  expect(page.url()).not.toContain(voter.phone);

  // One online participation, and one ballot in the cast box, which opens to the choices.
  const stored = await asOwner(async (client) => {
    const participation = await client.query<{ member_id: string; channel: string }>(
      `SELECT member_id, channel FROM voter_participation WHERE election_id = $1`,
      [setup.electionId],
    );
    const ballots = await client.query<{ ciphertext: Buffer }>(
      `SELECT ciphertext FROM ballot_cast WHERE election_id = $1`,
      [setup.electionId],
    );
    const positions = await client.query<{ id: string; title: string }>(
      `SELECT id, title FROM position WHERE election_id = $1 ORDER BY sort_order`,
      [setup.electionId],
    );
    const candidate = await client.query<{ id: string }>(
      `SELECT id FROM candidate WHERE election_id = $1 AND member_id = $2`,
      [setup.electionId, chair[1].id],
    );
    return {
      participation: participation.rows,
      ballots: ballots.rows.map((r) => new Uint8Array(r.ciphertext)),
      positions: positions.rows,
      chairCandidate: candidate.rows[0]!.id,
    };
  });
  expect(stored.participation).toEqual([{ member_id: voter.id, channel: "ONLINE" }]);
  expect(stored.ballots).toHaveLength(1);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    PRIVATE_JWK,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const choices = await decryptBallot(
    { privateKey, publicKey: Buffer.from(PUBLIC_KEY, "hex") },
    setup.electionId,
    stored.ballots[0]!,
  );
  expect(choices).toEqual([
    { positionId: stored.positions[0]!.id, candidateId: stored.chairCandidate },
    { positionId: stored.positions[1]!.id, candidateId: null },
  ]);
});

/**
 * Ends the 60-second wait FR-2 puts between two codes to one phone, without sleeping through it,
 * as status-check.spec.ts does: moves the phone's last code back a minute in its resend limit,
 * as the database owner. `pnpm start` reads RATE_LIMIT_SECRET from .dev.vars too.
 */
async function letAMinutePass(phone: string) {
  const secret = parseEnv(readFileSync(".dev.vars", "utf8")).RATE_LIMIT_SECRET;
  if (!secret) throw new Error("RATE_LIMIT_SECRET is not set in .dev.vars");
  const phoneE164 = `+254${phone.slice(1)}`;
  const key = `otp:phone:resend:${createHmac("sha256", secret).update(phoneE164).digest("hex")}`;
  const moved = await asOwner((client) =>
    client.query(
      `UPDATE rate_limit_bucket SET window_start = window_start - interval '1 minute' WHERE key = $1`,
      [key],
    ),
  );
  expect(moved.rowCount, "the earlier code is counted against this phone").toBe(1);
}

test("a member who comes back with a new code sees the election as voted, with no ballot (D57)", async ({
  page,
}) => {
  await letAMinutePass(setup.voter.phone);
  await signIn(page, setup.voter);
  const card = page.getByRole("listitem").filter({ hasText: setup.title });
  await expect(card.getByText(en.vote_status_voted)).toBeVisible({ timeout: 30_000 });
  await expect(card.getByRole("button", { name: new RegExp(`^${en.vote_start}`) })).toHaveCount(0);
});

test("every non-match gets the same answer (rule 3)", async ({ page }) => {
  // A candidate's phone with the voter's FWO number: no member has both.
  await signIn(page, { fwo: setup.voter.fwo, phone: setup.chair[0].phone });
  await expect(page.getByText(en.vote_none)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(setup.voter.name)).toHaveCount(0);
  await expect(page.getByText(setup.title)).toHaveCount(0);
});

test("first load stays under 200 KB, isn't cached, and Turnstile waits for the code step", async ({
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
  const response = await page.goto("/vote", { waitUntil: "networkidle" });
  await Promise.all(pending);
  page.off("requestfinished", count);
  expect(firstLoad).toBeLessThan(PAGE_WEIGHT_BUDGET_BYTES);
  expect(turnstileOnFirstLoad).toBe(0);
  expect(response!.headers()["cache-control"]).toContain("no-store");
});

test("while voting is open, the homepage leads to /vote with a plain link (#226)", async ({
  page,
}) => {
  await page.goto("/");
  const band = page.getByRole("region", { name: en.home_vote_open_title });
  await expect(band).toBeVisible();
  await scan(page);
  const link = band.getByRole("link", { name: en.vote_title });
  await expect(link).toHaveAttribute("href", "/vote");
  // A client-side navigation (<Link>) would fetch no new document and keep the homepage's
  // policy, which blocks Turnstile: so require a document load that carries Turnstile's policy.
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().resourceType() === "document" && new URL(r.url()).pathname === "/vote",
    ),
    link.click(),
  ]);
  expect(response.headers()["content-security-policy"]).toContain(
    "frame-src https://challenges.cloudflare.com",
  );
});

test("while voting is open, the header's blue pill is Vote, outlined and current on /vote (#248)", async ({
  page,
}) => {
  const pill = page
    .getByRole("banner")
    .getByRole("link", { name: en.nav_vote, exact: true })
    .filter({ visible: true });
  for (const path of ["/", "/about", "/give", "/privacy"]) {
    await page.goto(path);
    await expect(pill).toHaveAttribute("href", "/vote");
    await expect(pill).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(pill).toBeInViewport({ ratio: 1 });
  }
  // A plain link: the ballot loads Turnstile, whose CSP is set per page load.
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().resourceType() === "document" && new URL(r.url()).pathname === "/vote",
    ),
    pill.click(),
  ]);
  expect(response.headers()["content-security-policy"]).toContain(
    "frame-src https://challenges.cloudflare.com",
  );
  // The ballot's own button is the solid one here.
  await expect(pill).toHaveAttribute("aria-current", "page");
  await expect(pill).toHaveCSS("background-color", "rgb(255, 255, 255)");
});
