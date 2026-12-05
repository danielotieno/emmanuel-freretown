import { test, type Browser } from "@playwright/test";
import { Client } from "pg";
import {
  ADMIN,
  disableCreatedStaff,
  expect,
  expectNoAxeViolations,
  preparePage,
  randomDigits,
  signIn,
} from "./staff-helpers";

// Election day on the staff portal (#35, #36, D38, D72): an Election Committee Member checks
// members in at a pilot, and after voting closes one enters the paper totals and another confirms
// them. Then the pilot is tallied and declared from paper alone, and only after that are its
// online ballots exported, their totals entered and confirmed, and compared with paper. A Super
// Administrator can't open any of election day. Synthetic staff, members and election only, set
// up and removed with the owner's credentials (the screens for setting one up have their own
// journey, elections.spec.ts).
//
// Chromium only, like the other staff journeys: admin.localhost resolves in Chromium alone.

test.describe.configure({ timeout: 240_000 });

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "admin.localhost resolves in Chromium only");
  await preparePage(page, context);
});

const elections: string[] = [];
const members: string[] = [];

async function asOwner<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * A pilot election for Jerusalem HBC with voting open and online voting on: two accepted
 * candidates for Chairperson, a voter who hasn't voted and one who voted online. The triggers
 * run the lifecycle as for any election.
 */
async function pilotWithVotingOpen() {
  const tag = randomDigits(6);
  return asOwner(async (client) => {
    await client.query("BEGIN");
    // A phone at the freeze lets a member vote online (E1): only the online voter has one.
    const person = async (name: string, n: number, phone: string | null = null) => {
      const fwoNumber = `8${tag}${n}`;
      const { rows } = await client.query<{ id: string }>(
        `WITH m AS (
           INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
           VALUES ($1, $2, $3, 'en', now() - interval '1 day') RETURNING id)
         INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
         SELECT m.id, (SELECT id FROM hbc WHERE name = 'Jerusalem'), now() - interval '1 day'
           FROM m RETURNING member_id AS id`,
        [fwoNumber, name, phone],
      );
      members.push(rows[0]!.id);
      return { id: rows[0]!.id, name, fwoNumber };
    };
    const first = await person(`Election Candidate ${tag} Achieng`, 1);
    const second = await person(`Election Candidate ${tag} Baraka`, 2);
    const voter = await person(`Election Voter ${tag} Chao`, 3);
    const online = await person(`Election Voter ${tag} Dalila`, 4, `+25479${tag}4`);

    const title = `E2E pilot ${tag}`;
    const created = await client.query<{ id: string }>(
      `INSERT INTO election (is_pilot, title, scope_type, hbc_id, created_by_user_id,
                             voting_opens_at, voting_closes_at)
       VALUES (true, $1, 'HBC', (SELECT id FROM hbc WHERE name = 'Jerusalem'), 'e2e',
               now() - interval '1 hour', now() + interval '1 hour') RETURNING id`,
      [title],
    );
    const electionId = created.rows[0]!.id;
    elections.push(electionId);
    const position = await client.query<{ id: string }>(
      `INSERT INTO position (election_id, title, sort_order) VALUES ($1, 'Chairperson', 1)
       RETURNING id`,
      [electionId],
    );
    await client.query(`UPDATE election SET status = 'NOMINATIONS_OPEN' WHERE id = $1`, [
      electionId,
    ]);
    for (const candidate of [first, second]) {
      await client.query(
        `INSERT INTO candidate (position_id, election_id, member_id, source,
                                nominated_by_member_id, seconded_by_member_id, status,
                                entered_by_user_id)
         VALUES ($1, $2, $3, 'PRE', $4, $5, 'ACCEPTED', 'e2e')`,
        [position.rows[0]!.id, electionId, candidate.id, voter.id, online.id],
      );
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
    // A well-formed key no one holds: no ballot is cast in this journey.
    await client.query(`UPDATE election SET public_key = $2 WHERE id = $1`, [
      electionId,
      Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]),
    ]);
    await client.query(
      `UPDATE election SET key_confirmed_by_user_id = 'e2e', key_confirmed_at = now() WHERE id = $1`,
      [electionId],
    );
    await client.query(`UPDATE election SET status = 'VOTING_OPEN' WHERE id = $1`, [electionId]);
    await client.query(
      `INSERT INTO voter_participation (election_id, member_id, channel) VALUES ($1, $2, 'ONLINE')`,
      [electionId, online.id],
    );
    await client.query("COMMIT");
    return { electionId, title, first, second, voter, online };
  });
}

test.afterAll(async () => {
  await disableCreatedStaff();
  if (elections.length === 0) return;
  await asOwner(async (client) => {
    for (const table of [
      "online_tally",
      "election_turnout",
      "ballot",
      "paper_tally",
      "pilot_paper_checkin",
      "voter_participation",
      "electorate_entry",
      "election_list_check",
      "candidate",
      "position",
    ]) {
      await client.query(`DELETE FROM ${table} WHERE election_id = ANY($1)`, [elections]);
    }
    await client.query("DELETE FROM election WHERE id = ANY($1)", [elections]);
    // Another spec's election, frozen while these members existed, lists them in its electorate
    // too (specs run in parallel on the same HBC): take them out of it first.
    await client.query("DELETE FROM electorate_entry WHERE member_id = ANY($1)", [members]);
    await client.query("DELETE FROM member_hbc_assignment WHERE member_id = ANY($1)", [members]);
    await client.query("DELETE FROM member WHERE id = ANY($1)", [members]);
    await client.query(
      `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
        WHERE entity_id = ANY($1)`,
      [elections],
    );
  });
});

async function signedIn(browser: Browser, roles: string[], name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await preparePage(page, context);
  await signIn(page, roles, name);
  return { context, page };
}

test("a committee member checks members in; two enter and confirm the paper totals", async ({
  page,
  browser,
}) => {
  const day = await pilotWithVotingOpen();
  await signIn(page, ["ELECTION_COMMITTEE_MEMBER"], "Committee One");

  // The navigation opens election day, which lists the election.
  await page.getByRole("link", { name: "Election day" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Election day" })).toBeVisible();
  await expectNoAxeViolations(page);
  await page.getByRole("link", { name: new RegExp(day.title) }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: `Check-in: ${day.title}` }),
  ).toBeVisible();
  await expect(
    page.getByText("This is a pilot: the paper vote is the official one."),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");

  // By FWO number: a member who hasn't voted is checked in.
  const search = async (terms: string) => {
    await page.getByLabel("FWO number or name").fill(terms);
    await page.getByRole("button", { name: "Search" }).click();
  };
  await search(day.voter.fwoNumber);
  await expect(page.getByText("1 match.")).toBeVisible();
  await page.getByRole("button", { name: `Check in ${day.voter.name}` }).click();
  await expect(
    page.getByText(`${day.voter.name} is checked in. Give them a paper ballot.`),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: `Check in ${day.voter.name}` })).toHaveCount(0);
  await expect(page.getByText(/· Checked in$/)).toBeVisible();
  // Nothing typed reaches the address bar (rule 2).
  expect(page.url()).toBe(`${ADMIN}/election-day/${day.electionId}/check-in`);
  await expectNoAxeViolations(page);

  // By name: an online voter still gets a paper ballot at a pilot, and it is recorded (D38).
  await search(day.online.name);
  await expect(page.getByText(/· Voted online$/)).toBeVisible();
  await page.getByRole("button", { name: `Check in ${day.online.name}` }).click();
  await expect(page.getByText(/has already voted online\. This is a pilot/)).toBeVisible();
  await expect(page.getByText(/· Voted online, paper ballot given$/)).toBeVisible();

  // Someone who isn't in the list isn't found (D72).
  await search("Nobody Of That Name");
  await expect(page.getByText(/No one in this election's list matches\./)).toBeVisible();

  // Voting closes (the committee's own screens for it are covered in elections.spec.ts).
  await asOwner((client) =>
    client.query(`UPDATE election SET status = 'VOTING_CLOSED' WHERE id = $1`, [day.electionId]),
  );

  // The first committee member enters the paper totals, and can't confirm them.
  await page.goto(`${ADMIN}/election-day/${day.electionId}/paper-totals`);
  await expect(
    page.getByRole("heading", { level: 1, name: `Paper totals: ${day.title}` }),
  ).toBeVisible();
  await expect(page.getByText("2 members were checked in for a paper ballot.")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectNoAxeViolations(page);
  await page.getByLabel(day.first.name).fill("5");
  await page.getByLabel(day.second.name).fill("x");
  await page.getByLabel("Abstentions").fill("1");
  await page.getByLabel("Spoilt ballots").fill("0");
  await page.getByRole("button", { name: "Save totals for Chairperson" }).click();
  await expect(page.getByText("Enter a whole number, 0 or more, in every box.")).toBeVisible();
  // A refused save keeps every figure typed.
  await expect(page.getByLabel(day.first.name)).toHaveValue("5");
  await expect(page.getByLabel(day.second.name)).toHaveValue("x");
  await page.getByLabel(day.second.name).fill("3");
  await page.getByRole("button", { name: "Save totals for Chairperson" }).click();
  await expect(
    page.getByText("Entered by you. Another committee member must confirm these totals."),
  ).toBeVisible();
  await expect(page.getByText("Paper ballots, as entered")).toBeVisible();
  await expect(page.getByRole("button", { name: /Confirm these totals/ })).toHaveCount(0);
  await expectNoAxeViolations(page);

  // A second committee member confirms them; then they are final.
  const second = await signedIn(browser, ["ELECTION_COMMITTEE_MEMBER"], "Committee Two");
  await second.page.goto(`${ADMIN}/election-day/${day.electionId}/paper-totals`);
  await expect(second.page.getByText(/Entered by another committee member\./)).toBeVisible();
  await expect(second.page.getByLabel(day.first.name)).toHaveValue("5");
  await second.page.waitForLoadState("networkidle");
  await second.page.getByRole("button", { name: "Confirm these totals for Chairperson" }).click();
  await expect(
    second.page.getByText("Confirmed by a second committee member. Final."),
  ).toBeVisible();
  await expect(second.page.getByRole("textbox")).toHaveCount(0);
  await expect(second.page.getByRole("button", { name: /totals/ })).toHaveCount(0);
  await expectNoAxeViolations(second.page);
  await second.context.close();

  // A Super Administrator is no election officer (D72): no link, and the pages don't exist.
  const admin = await signedIn(browser, ["SUPER_ADMIN"], "Super Admin");
  await expect(admin.page.getByRole("link", { name: "Election day" })).toHaveCount(0);
  for (const path of ["", `/${day.electionId}/check-in`, `/${day.electionId}/paper-totals`]) {
    const response = await admin.page.goto(`${ADMIN}/election-day${path}`);
    expect(response?.status()).toBe(404);
  }
  await admin.context.close();
});

/**
 * The pilot from `pilotWithVotingOpen`, closed: one online ballot shuffled, and the Chairperson's
 * paper totals entered and confirmed by two synthetic committee members (5 for the first
 * candidate, 3 for the second).
 */
async function pilotClosedWithPaperTotals() {
  const day = await pilotWithVotingOpen();
  await asOwner(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT public.cast_ballot($1::uuid, $2)", [
      day.electionId,
      Buffer.from("an e2e ballot no key opens"),
    ]);
    await client.query(`UPDATE election SET status = 'VOTING_CLOSED' WHERE id = $1`, [
      day.electionId,
    ]);
    await client.query("SELECT public.shuffle_ballots($1::uuid, 'e2e')", [day.electionId]);
    const { rows } = await client.query<{ id: string; member_id: string; position_id: string }>(
      "SELECT id, member_id, position_id FROM candidate WHERE election_id = $1",
      [day.electionId],
    );
    const positionId = rows[0]!.position_id;
    for (const c of rows) {
      await client.query(
        `INSERT INTO paper_tally (election_id, position_id, line, candidate_id, votes, entered_by_user_id)
         VALUES ($1, $2, 'CANDIDATE', $3, $4, 'e2e-a')`,
        [day.electionId, positionId, c.id, c.member_id === day.first.id ? 5 : 3],
      );
    }
    for (const line of ["ABSTAIN", "SPOILT"]) {
      await client.query(
        `INSERT INTO paper_tally (election_id, position_id, line, votes, entered_by_user_id)
         VALUES ($1, $2, $3, 0, 'e2e-a')`,
        [day.electionId, positionId, line],
      );
    }
    await client.query(
      `UPDATE paper_tally SET confirmed_by_user_id = 'e2e-b' WHERE election_id = $1`,
      [day.electionId],
    );
    await client.query("COMMIT");
  });
  return day;
}

test("a pilot is tallied and declared from paper, then its online totals are compared", async ({
  page,
  browser,
}) => {
  const day = await pilotClosedWithPaperTotals();
  await signIn(page, ["ELECTION_COMMITTEE_MEMBER"], "Committee One");

  // Sealed: the online page counts the ballot against participation, but offers no export.
  await page.goto(`${ADMIN}/election-day/${day.electionId}/online`);
  await expect(
    page.getByRole("heading", { level: 1, name: `Online ballots: ${day.title}` }),
  ).toBeVisible();
  await expect(page.getByText(/They match\./)).toBeVisible();
  await expect(page.getByText(/Sealed until the paper result is declared/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Download the ballot export" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Online totals" })).toHaveCount(0);
  await expectNoAxeViolations(page);

  // The election's page: ready to tally, then the result from paper, then declared.
  await page.goto(`${ADMIN}/elections/${day.electionId}`);
  await expect(
    page.getByText("Paper totals confirmed for 1 of 1 contested positions"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Tally the results" }).click();
  await expect(
    page.getByText("Tallied. Check each position's result, then declare the results."),
  ).toBeVisible();
  await expect(page.getByText(`${day.first.name}, elected`)).toBeVisible();
  await expectNoAxeViolations(page);
  await page.getByLabel(/I have checked the results below/).check();
  await page.getByRole("button", { name: "Declare the results" }).click();
  await expect(page.getByText(/The results are declared\./)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Results", exact: true })).toBeVisible();
  await expect(page.getByText(/· Elected$/)).toBeVisible();

  // Unsealed: the export downloads, as a file named by the election only.
  await page.goto(`${ADMIN}/election-day/${day.electionId}/online`);
  await page.waitForLoadState("networkidle");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download the ballot export" }).click();
  expect((await download).suggestedFilename()).toBe(`ballot-export-${day.electionId}.json`);

  // One committee member enters the online totals, another confirms them.
  await page.getByLabel(day.first.name).fill("0");
  await page.getByLabel(day.second.name).fill("1");
  await page.getByLabel("Abstentions").fill("0");
  await expect(page.getByLabel("Spoilt ballots")).toHaveCount(0);
  await page.getByRole("button", { name: "Save totals for Chairperson" }).click();
  await expect(
    page.getByText("Entered by you. Another committee member must confirm these totals."),
  ).toBeVisible();
  await expectNoAxeViolations(page);

  const second = await signedIn(browser, ["ELECTION_COMMITTEE_MEMBER"], "Committee Two");
  await second.page.goto(`${ADMIN}/election-day/${day.electionId}/online`);
  await second.page.waitForLoadState("networkidle");
  await second.page.getByRole("button", { name: "Confirm these totals for Chairperson" }).click();
  await expect(
    second.page.getByText("Confirmed by a second committee member. Final."),
  ).toBeVisible();

  // The comparison: online put the second candidate first, paper elected the first.
  await expect(
    second.page.getByRole("heading", { name: "Online compared with paper" }),
  ).toBeVisible();
  await expect(second.page.getByText("Don't agree")).toBeVisible();
  await expectNoAxeViolations(second.page);

  // The key's destruction is recorded once.
  await second.page.getByLabel(/The keyholders have destroyed the key file/).check();
  await second.page.getByRole("button", { name: "Record that the key is destroyed" }).click();
  await expect(second.page.getByText("Recorded: the keyholders destroyed the key.")).toBeVisible();
  await expect(second.page.getByText(/Destroyed, as recorded/)).toBeVisible();
  await second.context.close();

  // A Super Administrator sees the paper result but never the online page (ADR 0004 §5).
  const admin = await signedIn(browser, ["SUPER_ADMIN"], "Super Admin");
  const response = await admin.page.goto(`${ADMIN}/election-day/${day.electionId}/online`);
  expect(response?.status()).toBe(404);
  await admin.context.close();
});
