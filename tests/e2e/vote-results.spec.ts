import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request } from "@playwright/test";
import { Client } from "pg";
import en from "../../messages/en.json" with { type: "json" };
import { sendClientIp } from "./client-ip";
import { waitForStillness } from "./motion";
import { randomDigits } from "./staff-helpers";

// Official results on /vote/results (#228, D57, D80) on all four viewports. The server runs in
// test mode (E2E_TEST_MODE): no SMS is sent and the code is always 000000; Turnstile uses
// Cloudflare's always-pass test keys. Each viewport sets up its own declared official election
// for Damascus HBC (no other spec uses it), in which two synthetic candidates tie for
// Chairperson: a tie writes no office holder, so everything set up can be removed again.
// Synthetic members only, set up and removed with the owner's credentials.

test.describe.configure({ mode: "serial", timeout: 180_000 });

const PAGE_WEIGHT_BUDGET_BYTES = 200 * 1024; // rule 10
const TEST_CODE = "000000";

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
  roundTitle: string;
  title: string;
  a: Person;
  b: Person;
  voter: Person;
  outsider: Person;
  members: string[];
}

let setup: Setup | undefined;

/**
 * A declared official election for Damascus HBC, check-in only: Amani and Baraka tie for
 * Chairperson on paper (5 each, 1 left blank, 1 spoilt), and the voter was in its electorate.
 * The triggers run the lifecycle as for any election; the tied statuses are set as the module
 * sets them at the declaration. The outsider is a Jerusalem member, in no electorate of it.
 */
async function declaredTie(): Promise<Setup> {
  const tag = randomDigits(6);
  return asOwner(async (client) => {
    await client.query("BEGIN");
    const members: string[] = [];
    const person = async (name: string, n: number, hbc = "Damascus"): Promise<Person> => {
      const fwo = `8${tag}${n}`;
      const local = `07${randomDigits(8)}`;
      const { rows } = await client.query<{ id: string }>(
        `WITH m AS (
           INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
           VALUES ($1, $2, $3, 'en', now() - interval '1 day') RETURNING id)
         INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
         SELECT m.id, (SELECT id FROM hbc WHERE name = $4), now() - interval '1 day'
           FROM m RETURNING member_id AS id`,
        [fwo, name, `+254${local.slice(1)}`, hbc],
      );
      members.push(rows[0]!.id);
      return { id: rows[0]!.id, name, fwo, phone: local };
    };
    const a = await person(`Result Candidate ${tag} Amani`, 1);
    const b = await person(`Result Candidate ${tag} Baraka`, 2);
    const voter = await person(`Result Voter ${tag} Esther`, 3);
    const outsider = await person(`Result Outsider ${tag} Faraji`, 4, "Jerusalem");

    const roundTitle = `E2E results round ${tag}`;
    const title = `E2E results ${tag}`;
    const { rows: r } = await client.query<{ id: string }>(
      `INSERT INTO election_round (title, created_by_user_id) VALUES ($1, 'e2e') RETURNING id`,
      [roundTitle],
    );
    const { rows: e } = await client.query<{ id: string }>(
      `INSERT INTO election (round_id, title, scope_type, hbc_id, online_voting,
                             created_by_user_id, voting_opens_at, voting_closes_at)
       VALUES ($1, $2, 'HBC', (SELECT id FROM hbc WHERE name = 'Damascus'), false, 'e2e',
               now() - interval '1 hour', now() + interval '1 hour')
       RETURNING id`,
      [r[0]!.id, title],
    );
    const electionId = e[0]!.id;
    const { rows: p } = await client.query<{ id: string }>(
      `INSERT INTO position (election_id, title, sort_order) VALUES ($1, 'Chairperson', 1)
       RETURNING id`,
      [electionId],
    );
    const positionId = p[0]!.id;
    await client.query(`UPDATE election SET status = 'NOMINATIONS_OPEN' WHERE id = $1`, [
      electionId,
    ]);
    const candidates: string[] = [];
    for (const m of [a, b]) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO candidate (position_id, election_id, member_id, source,
                                nominated_by_member_id, seconded_by_member_id, status,
                                entered_by_user_id)
         VALUES ($1, $2, $3, 'PRE', $4, $4, 'ACCEPTED', 'e2e') RETURNING id`,
        [positionId, electionId, m.id, voter.id],
      );
      candidates.push(rows[0]!.id);
    }
    await client.query(
      `INSERT INTO election_list_check (election_id, signer_name, signer_role, signed_on,
                                        recorded_by_user_id)
       VALUES ($1, 'Test Signer', 'HBC_CHAIR', (now() AT TIME ZONE 'Africa/Nairobi')::date, 'e2e')`,
      [electionId],
    );
    for (const status of ["NOMINATIONS_CLOSED", "VOTING_OPEN", "VOTING_CLOSED"]) {
      await client.query(`UPDATE election SET status = $2 WHERE id = $1`, [electionId, status]);
    }
    for (const id of candidates) {
      await client.query(
        `INSERT INTO paper_tally (election_id, position_id, line, candidate_id, votes, entered_by_user_id)
         VALUES ($1, $2, 'CANDIDATE', $3, 5, 'e2e-a')`,
        [electionId, positionId, id],
      );
    }
    for (const line of ["ABSTAIN", "SPOILT"]) {
      await client.query(
        `INSERT INTO paper_tally (election_id, position_id, line, votes, entered_by_user_id)
         VALUES ($1, $2, $3, 1, 'e2e-a')`,
        [electionId, positionId, line],
      );
    }
    await client.query(
      `UPDATE paper_tally SET confirmed_by_user_id = 'e2e-b' WHERE election_id = $1`,
      [electionId],
    );
    for (const status of ["TALLIED", "RESULTS_DECLARED"]) {
      await client.query(`UPDATE election SET status = $2 WHERE id = $1`, [electionId, status]);
    }
    await client.query(`UPDATE candidate SET status = 'TIED' WHERE election_id = $1`, [electionId]);
    await client.query("COMMIT");
    return { electionId, roundTitle, title, a, b, voter, outsider, members };
  });
}

test.beforeAll(async () => {
  setup = await declaredTie();
});

test.afterAll(async () => {
  if (!setup) return;
  const { electionId, roundTitle, members } = setup;
  await asOwner(async (client) => {
    for (const table of [
      "election_turnout",
      "paper_tally",
      "electorate_entry",
      "election_list_check",
      "candidate",
      "position",
    ]) {
      await client.query(`DELETE FROM ${table} WHERE election_id = $1`, [electionId]);
    }
    await client.query("DELETE FROM election WHERE id = $1", [electionId]);
    await client.query("DELETE FROM election_round WHERE title = $1", [roundTitle]);
    // Another viewport's election, frozen while these members existed, lists them too.
    await client.query("DELETE FROM electorate_entry WHERE member_id = ANY($1)", [members]);
    await client.query("DELETE FROM member_hbc_assignment WHERE member_id = ANY($1)", [members]);
    await client.query("DELETE FROM member WHERE id = ANY($1)", [members]);
    await client.query(
      `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
        WHERE entity_id = $1 AND redacted_at IS NULL`,
      [electionId],
    );
  });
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

/** FWO number and phone, then a code: up to the member's results. No declaration (D80). */
async function seeResults(page: Page, person: Pick<Person, "fwo" | "phone">, axe = false) {
  await page.goto("/vote/results");
  await expect(page.getByRole("heading", { name: en.vote_results_title, level: 1 })).toBeVisible();
  await expect(page.getByLabel(en.vote_declare_label)).toHaveCount(0);
  if (axe) await scan(page);
  await page.getByLabel(en.vote_phone_label).fill(person.phone);
  await page.getByLabel(en.vote_fwo_label).fill(person.fwo);
  await page.getByRole("button", { name: en.reg_continue }).click();
  await expect(page.getByText(en.vote_results_review_hint)).toBeVisible();
  await expect(page.locator('input[name="cf-turnstile-response"]')).toHaveValue(/.+/, {
    timeout: 15_000,
  });
  await page.getByRole("button", { name: en.reg_send_code }).click();
  await page.getByLabel(en.reg_code_label).fill(TEST_CODE);
  await page.getByRole("button", { name: en.vote_results_show }).click();
}

test("a member who could vote sees the result: the tie, each candidate's votes and the totals (D57)", async ({
  page,
}) => {
  const { voter, a, b, title } = setup!;
  await seeResults(page, voter, true);

  await expect(page.getByRole("heading", { name: en.vote_results_list_title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(`Viewing as ${voter.name}`)).toBeVisible();
  const card = page.getByRole("listitem").filter({ hasText: title });
  await expect(card.getByRole("heading", { name: title })).toBeVisible();
  const chair = card.getByRole("region", { name: "Chairperson" });
  await expect(
    chair.getByText(en.vote_outcome_tied.replace("{names}", [a.name, b.name].sort().join(", "))),
  ).toBeVisible();
  const rows: [string, string][] = [
    [a.name, "5"],
    [b.name, "5"],
    [en.vote_results_blank, "1"],
    [en.vote_results_spoilt, "1"],
    [en.vote_results_total, "12"],
  ];
  for (const [label, count] of rows) {
    await expect(chair.getByRole("row", { name: label })).toContainText(count);
  }
  await scan(page);
  // Nothing typed is in the URL (rule 2).
  expect(page.url()).not.toContain(voter.fwo);
  expect(page.url()).not.toContain(voter.phone);
});

test("a member who couldn't vote in it gets the same answer as a non-match (rule 3)", async ({
  page,
}) => {
  const { outsider, title } = setup!;
  await seeResults(page, outsider);
  await expect(page.getByText(en.vote_results_none)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(title)).toHaveCount(0);
  await expect(page.getByText(outsider.name)).toHaveCount(0);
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
  const response = await page.goto("/vote/results", { waitUntil: "networkidle" });
  await Promise.all(pending);
  page.off("requestfinished", count);
  expect(firstLoad).toBeLessThan(PAGE_WEIGHT_BUDGET_BYTES);
  expect(turnstileOnFirstLoad).toBe(0);
  expect(response!.headers()["cache-control"]).toContain("no-store");
});
