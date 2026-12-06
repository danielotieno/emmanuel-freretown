import { createHash } from "node:crypto";
import { test, type Browser, type Page } from "@playwright/test";
import { Client } from "pg";
import {
  ADMIN,
  createMember,
  createStaff,
  disableCreatedStaff,
  expect,
  expectNoAxeViolations,
  preparePage,
  randomDigits,
  signIn,
} from "./staff-helpers";

// Elections administration on the staff portal (#204): an Election Committee Member starts a
// round, creates a pilot, enters nominations, closes them, and enters the public key and
// confirms its fingerprint; a Super Administrator administers but never sees the key's forms,
// and grants Election Committee Member with a member record; Membership Administrators and
// Registration Officers see nothing. A tie at a declared official election gets its re-run
// (#228, D77). A department's roster is confirmed on its leader's signed list (#171, D62).
// Synthetic staff, members and elections only, removed with the owner's credentials.
//
// Chromium only, like the other staff journeys: admin.localhost resolves in Chromium alone.

test.describe.configure({ timeout: 300_000 });

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "admin.localhost resolves in Chromium only");
  await preparePage(page, context);
});

const elections: string[] = [];
const rounds: string[] = [];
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
 * A synthetic member of Zion Freretown HBC since yesterday, so in a new election's electorate.
 * Not Jerusalem: election-day.spec.ts runs its pilot there, and removes its own members.
 */
async function person(name: string) {
  const fwoNumber = `7${randomDigits(9)}`;
  return asOwner(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `WITH m AS (
         INSERT INTO member (fwo_number, full_name, language, created_at)
         VALUES ($1, $2, 'en', now() - interval '1 day') RETURNING id)
       INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
       SELECT m.id, (SELECT id FROM hbc WHERE name = 'Zion Freretown'), now() - interval '1 day'
         FROM m RETURNING member_id AS id`,
      [fwoNumber, name],
    );
    members.push(rows[0]!.id);
    return { id: rows[0]!.id, name, fwoNumber };
  });
}

test.afterAll(async () => {
  await disableCreatedStaff();
  await asOwner(async (client) => {
    // First: a confirmed period names its election's list check (#171).
    await client.query("DELETE FROM department_membership WHERE member_id = ANY($1)", [members]);
    // Re-runs first: each names its original's tied position (D77).
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM election WHERE id = ANY($1) ORDER BY kind = 'RERUN' DESC",
      [elections],
    );
    for (const { id } of rows) {
      for (const table of [
        "election_turnout",
        "paper_tally",
        "electorate_entry",
        "election_list_removal",
        "election_list_check",
        "candidate",
        "position",
      ]) {
        await client.query(`DELETE FROM ${table} WHERE election_id = $1`, [id]);
      }
      await client.query("DELETE FROM election WHERE id = $1", [id]);
    }
    await client.query("DELETE FROM election_round WHERE title = ANY($1)", [rounds]);
    // Another worker's election may have frozen these members into its list of voters: those
    // stay until a later run finds them free.
    const free = `NOT EXISTS (SELECT 1 FROM electorate_entry e WHERE e.member_id = m.id)
                  AND NOT EXISTS (SELECT 1 FROM candidate c WHERE m.id IN
                        (c.member_id, c.nominated_by_member_id, c.seconded_by_member_id))
                  AND NOT EXISTS (SELECT 1 FROM role_assignment r WHERE r.member_id = m.id)`;
    await client.query(
      `DELETE FROM member_hbc_assignment a USING member m
        WHERE a.member_id = m.id AND m.id = ANY($1)
          AND ${free}`,
      [members],
    );
    await client.query(
      `DELETE FROM member m
        WHERE m.id = ANY($1) AND ${free}`,
      [members],
    );
    await client.query(
      `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
        WHERE entity_id = ANY($1)`,
      [elections],
    );
  });
});

/** The list code printed at the top of a list check's sheet (#171). */
async function printedCode(page: Page) {
  const text = await page.getByText(/List code [0-9A-F]{4}-[0-9A-F]{4}/).textContent();
  return text!.match(/[0-9A-F]{4}-[0-9A-F]{4}/)![0];
}

/** Declares a department for synthetic members, a day ago, as the owner. */
async function declare(memberIds: string[], department: string) {
  await asOwner((client) =>
    client.query(
      `INSERT INTO department_membership (member_id, department_id, state, valid_from)
       SELECT m, (SELECT id FROM department WHERE name = $2), 'DECLARED', now() - interval '1 day'
         FROM unnest($1::uuid[]) m`,
      [memberIds, department],
    ),
  );
}

async function signedIn(browser: Browser, roles: string[], name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await preparePage(page, context);
  await signIn(page, roles, name);
  return { context, page };
}

/** Picks a member in one of a form's pickers, by what is typed. */
async function pick(page: Page, label: string, terms: string, name: string) {
  const group = page.getByRole("group", { name: label });
  await group.getByRole("searchbox").fill(terms);
  await group.getByRole("button", { name: `Find the ${label.toLowerCase()}` }).click();
  await group.getByRole("button", { name: new RegExp(name) }).click();
  await expect(
    group.getByRole("button", { name: `Change the ${label.toLowerCase()}` }),
  ).toBeVisible();
}

test("the committee runs a pilot up to voting; other roles see only what is theirs", async ({
  page,
  browser,
}) => {
  const tag = randomDigits(6);
  const achieng = await person(`Nominee ${tag} Achieng`);
  const baraka = await person(`Nominee ${tag} Baraka`);
  const nominator = await person(`Nominator ${tag} Chao`);
  const seconder = await person(`Seconder ${tag} Dalila`);
  const title = `E2E pilot ${tag}`;
  const round = `E2E round ${tag}`;
  rounds.push(round);

  await signIn(page, ["ELECTION_COMMITTEE_MEMBER"], "Committee One");
  await page.getByRole("link", { name: "Elections", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Elections" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectNoAxeViolations(page);

  // A round, for the official elections.
  await page.getByLabel("Name of the round").fill("x");
  await page.getByRole("button", { name: "Create round" }).click();
  await expect(page.getByText("Give the round a name of 2 to 120 characters.")).toBeVisible();
  await page.getByLabel("Name of the round").fill(round);
  await page.getByRole("button", { name: "Create round" }).click();
  await expect(page.getByText("Round created.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: round })).toBeVisible();

  // A pilot for Zion Freretown HBC, with the HBC template's three positions (D81).
  await page.getByRole("link", { name: "New election" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New election" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expectNoAxeViolations(page);
  await page.getByLabel("Title").fill(title);
  await page.getByRole("button", { name: "Create election" }).click();
  await expect(page.getByText("Choose who votes in this election.")).toBeVisible();
  await expect(page.getByLabel("Title")).toHaveValue(title);
  await page.getByLabel("Who votes").selectOption({ label: "Zion Freretown" });
  await page.getByRole("button", { name: "Create election" }).click();
  await expect(page.getByText("Election created as a draft.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const electionId = new URL(page.url()).pathname.split("/").pop()!;
  elections.push(electionId);
  await expect(page.getByText("Zion Freretown HBC · Pilot: paper is official")).toBeVisible();
  for (const position of ["Chairperson", "Secretary", "Treasurer"]) {
    await expect(
      page.getByRole("heading", { level: 3, name: position, exact: true }),
    ).toBeVisible();
  }
  for (const removed of ["Vice Chairperson", "Assistant Secretary"]) {
    await expect(page.getByRole("heading", { level: 3, name: removed })).toHaveCount(0);
  }
  await page.waitForLoadState("networkidle");
  await expectNoAxeViolations(page);

  // The details: a window that closes before it opens is refused, and what was typed stays.
  await page.getByLabel("Voting opens").fill("2027-01-17T10:00");
  await page.getByLabel("Voting closes").fill("2027-01-17T09:00");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.getByText(/voting must close after it opens/)).toBeVisible();
  await expect(page.getByLabel("Voting opens")).toHaveValue("2027-01-17T10:00");
  await page.getByLabel("Voting closes").fill("2027-01-17T13:00");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await expect(page.getByLabel("Voting closes")).toHaveValue("2027-01-17T13:00");

  // Someone else changes the election meanwhile: the save is refused, and the form shows the
  // election as it is now, not what was typed, so a second save can't undo their change.
  await asOwner((client) =>
    client.query(
      `UPDATE election SET voting_closes_at = voting_closes_at + interval '1 hour',
                           version = version + 1 WHERE id = $1`,
      [electionId],
    ),
  );
  await page.getByLabel("Title").fill(`${title} again`);
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(
    page.getByText(/Someone changed this election after you opened the page\./),
  ).toBeVisible();
  await expect(page.getByLabel("Voting closes")).toHaveValue("2027-01-17T14:00");
  await expect(page.getByLabel("Title")).toHaveValue(title);

  // Nominations open only once the box is ticked.
  await page.getByLabel(/the list of voters is counted from now/).check();
  await page.getByRole("button", { name: "Open nominations" }).click();
  await expect(page.getByText("Nominations are open.", { exact: true })).toBeVisible();
  await expect(page.getByText("As it would be if nominations closed now.")).toBeVisible();

  // A nomination made beforehand, already accepted: the candidate by FWO number.
  await page.getByRole("link", { name: "Enter a nomination for Chairperson" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Nomination for Chairperson" }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "Enter nomination" }).click();
  await expect(
    page.getByText("Choose the candidate, the nominator and the seconder."),
  ).toBeVisible();
  await pick(page, "Candidate", achieng.fwoNumber, achieng.name);
  await pick(page, "Nominator", nominator.name, nominator.name);
  await pick(page, "Seconder", `seconder ${tag}`, seconder.name);
  await expectNoAxeViolations(page);
  // Nothing typed or picked reaches the address bar (rule 2).
  expect(page.url()).toMatch(
    new RegExp(`^${ADMIN}/elections/${electionId}/nominate\\?position=[0-9a-f-]{36}$`),
  );
  await page.getByLabel("The nominee has already accepted").check();
  await page.getByRole("button", { name: "Enter nomination" }).click();
  await expect(page.getByText("Nomination entered.")).toBeVisible();
  await expect(page.getByText("Nominated beforehand · Accepted")).toBeVisible();

  // The same member again for the same position is refused, and the picks stay.
  await page.getByRole("link", { name: "Enter a nomination for Chairperson" }).click();
  await page.waitForLoadState("networkidle");
  await pick(page, "Candidate", achieng.fwoNumber, achieng.name);
  await pick(page, "Nominator", nominator.fwoNumber, nominator.name);
  await pick(page, "Seconder", seconder.fwoNumber, seconder.name);
  await page.getByRole("button", { name: "Enter nomination" }).click();
  await expect(page.getByText("This member is already nominated for this position.")).toBeVisible();
  // A second nominee, from the floor, who hasn't answered yet.
  await page.getByRole("button", { name: "Change the candidate" }).click();
  await pick(page, "Candidate", baraka.name, baraka.name);
  await page.getByLabel("From the floor").check();
  await page.getByRole("button", { name: "Enter nomination" }).click();
  await expect(page.getByText("From the floor · Waiting for their answer")).toBeVisible();

  // Nominations can't close while one waits for an answer.
  await page.getByLabel(/nominations can't be opened again/).check();
  await page.getByRole("button", { name: "Close nominations" }).click();
  await expect(
    page.getByText(/Nominations can't close yet: a nomination is still waiting/),
  ).toBeVisible();
  expect(page.url()).toBe(`${ADMIN}/elections/${electionId}?refused=nominations_pending`);
  await page.getByRole("button", { name: `Accepted by ${baraka.name}` }).click();
  await expect(page.getByText("Recorded: the nominee accepted.")).toBeVisible();
  // Nor before the HBC's list is checked (D58, #139).
  await page.getByLabel(/nominations can't be opened again/).check();
  await page.getByRole("button", { name: "Close nominations" }).click();
  await expect(page.getByText(/Nominations can't close yet: the list check/)).toBeVisible();
  expect(page.url()).toBe(`${ADMIN}/elections/${electionId}?refused=list_check_pending`);

  // The list: names only, numbered, printed and checked on paper, then recorded.
  await page.getByRole("link", { name: /List check \(D58\)/ }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "List check: Zion Freretown" }),
  ).toBeVisible();
  await expect(page.getByRole("cell", { name: achieng.name, exact: true })).toBeVisible();
  // A screen reader hears whose box it is.
  await expect(
    page.getByRole("checkbox", { name: `${achieng.name}: doesn't belong` }),
  ).not.toBeChecked();
  await expect(page.getByText(achieng.fwoNumber)).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.getByRole("button", { name: "Record the list check" }).click();
  await expect(page.getByText("Choose who signed the list.")).toBeVisible();
  await page.getByLabel("The HBC's chairperson", { exact: true }).check();
  await page.getByLabel("List code on the signed sheet").fill(await printedCode(page));
  await page.getByLabel("Their name").fill("Test Chairperson");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
  await page.getByLabel("Date signed").fill(today);
  await page.getByLabel(/This matches the signed list/).check();
  await page.getByRole("button", { name: "Record the list check" }).click();
  await expect(page.getByText(/List check recorded\./)).toBeVisible();
  // Nothing typed reaches the address bar (rule 2).
  expect(page.url()).toBe(`${ADMIN}/elections/${electionId}/list?done=recorded`);
  await expect(page.getByText("Test Chairperson", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "The election" }).click();

  await page.getByLabel(/nominations can't be opened again/).check();
  await page.getByRole("button", { name: "Close nominations" }).click();
  await expect(page.getByText(/Nominations are closed\./)).toBeVisible();
  await expect(page.getByText("The list is fixed.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Enter a nomination/ })).toHaveCount(0);

  // Voting can't open without the key.
  await page.getByRole("button", { name: "Open voting" }).click();
  await expect(page.getByText(/Voting can't open yet\./)).toBeVisible();

  // The public key: a well-formed key no one holds, and its fingerprint in groups of four.
  const key = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]);
  const fingerprint = createHash("sha256").update(key).digest().subarray(0, 16).toString("hex");
  const grouped = fingerprint.replace(/(.{4})(?!$)/g, "$1 ");
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Public key, pasted from the tool").fill("not a key");
  await page.getByRole("button", { name: "Enter key" }).click();
  await expect(page.getByText(/That isn't a public key from the ballot-keys tool\./)).toBeVisible();
  await page.getByLabel("Public key, pasted from the tool").fill(key.toString("hex"));
  await page.getByRole("button", { name: "Enter key" }).click();
  await expect(page.getByText(grouped)).toBeVisible();
  await expect(page.getByText("Fingerprint · Not confirmed yet")).toBeVisible();
  const typed = page.getByLabel("The fingerprint the keyholders read from their tool");
  await typed.fill(`${fingerprint.slice(0, 31)}${fingerprint.endsWith("0") ? "1" : "0"}`);
  await page.getByRole("button", { name: "Confirm fingerprint" }).click();
  await expect(
    page.getByText(/That fingerprint doesn't match the key entered here\./),
  ).toBeVisible();
  await typed.fill(grouped.toUpperCase());
  await page.getByRole("button", { name: "Confirm fingerprint" }).click();
  await expect(page.getByText("Fingerprint confirmed and recorded.")).toBeVisible();
  await expect(page.getByText("Fingerprint · Confirmed before voting")).toBeVisible();
  await expectNoAxeViolations(page);
  expect(page.url()).not.toContain(fingerprint);

  // A Super Administrator administers, but the key's forms are the committee's alone.
  const admin = await signedIn(browser, ["SUPER_ADMIN"], "Super Admin");
  await admin.page.getByRole("link", { name: "Elections", exact: true }).click();
  await admin.page.getByRole("link", { name: new RegExp(title) }).click();
  await expect(admin.page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(
    admin.page.getByText("Entered, and its fingerprint confirmed, by the election committee."),
  ).toBeVisible();
  await expect(admin.page.getByRole("textbox", { name: /key|fingerprint/i })).toHaveCount(0);
  await expect(admin.page.getByRole("button", { name: /key|fingerprint/i })).toHaveCount(0);
  await expect(admin.page.getByText(grouped)).toHaveCount(0);
  await expect(admin.page.getByRole("button", { name: "Open voting" })).toBeVisible();

  // They grant Election Committee Member with the person's member record, picked by search.
  // A role grant is never changed or deleted, so the member it names stays, like the staff user.
  const record = await createMember(`Committee Record ${tag}`);
  const officer = await createStaff(["REGISTRATION_OFFICER"], "Officer To Promote");
  await admin.page.goto(`${ADMIN}/staff/${officer.split("@")[0]}`);
  await admin.page.waitForLoadState("networkidle");
  await admin.page.getByText("Grant Election Committee Member", { exact: true }).first().click();
  await admin.page.getByRole("button", { name: "Grant Election Committee Member" }).click();
  await expect(
    admin.page.getByText("Choose the person's member record, or say that they have none."),
  ).toBeVisible();
  await admin.page.getByText("Grant Election Committee Member", { exact: true }).first().click();
  await pick(admin.page, "Member record", record.fwoNumber, `Committee Record ${tag}`);
  await expectNoAxeViolations(admin.page);
  await admin.page.getByRole("button", { name: "Grant Election Committee Member" }).click();
  await expect(admin.page.getByText("Role granted.")).toBeVisible();
  await expect(
    admin.page.getByRole("button", { name: "Revoke Election Committee Member" }),
  ).toBeVisible();
  await admin.context.close();

  // Voting opens once the window and the key are there.
  await page.reload();
  await page.getByRole("button", { name: "Open voting" }).click();
  await expect(page.getByText("Voting is open.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close voting" })).toBeVisible();
  await expect(page.getByLabel("Title")).toHaveCount(0);

  // Membership Administrators and Registration Officers: no link, and the pages don't exist.
  for (const role of ["MEMBERSHIP_ADMIN", "REGISTRATION_OFFICER"]) {
    const other = await signedIn(browser, [role], "Not Elections");
    await expect(other.page.getByRole("link", { name: "Elections", exact: true })).toHaveCount(0);
    for (const path of ["", "/new", `/${electionId}`]) {
      const response = await other.page.goto(`${ADMIN}/elections${path}`);
      expect(response?.status()).toBe(404);
    }
    await other.context.close();
  }
});

/**
 * A declared official election for Zion Freretown HBC, check-in only, in which two synthetic
 * candidates tie for Chairperson on paper. The triggers run the lifecycle as for any election;
 * the tied statuses are set as the module sets them at the declaration.
 */
async function declaredTie(tag: string) {
  const a = await person(`Tie Candidate ${tag} Amani`);
  const b = await person(`Tie Candidate ${tag} Baraka`);
  const proposer = await person(`Tie Proposer ${tag}`);
  const round = `E2E round ${tag}`;
  rounds.push(round);
  const title = `E2E tie ${tag}`;
  return asOwner(async (client) => {
    await client.query("BEGIN");
    const { rows: r } = await client.query<{ id: string }>(
      `INSERT INTO election_round (title, created_by_user_id) VALUES ($1, 'e2e') RETURNING id`,
      [round],
    );
    const { rows: e } = await client.query<{ id: string }>(
      `INSERT INTO election (round_id, title, scope_type, hbc_id, online_voting,
                             created_by_user_id, voting_opens_at, voting_closes_at)
       VALUES ($1, $2, 'HBC', (SELECT id FROM hbc WHERE name = 'Zion Freretown'), false, 'e2e',
               now() - interval '1 hour', now() + interval '1 hour')
       RETURNING id`,
      [r[0]!.id, title],
    );
    const electionId = e[0]!.id;
    elections.push(electionId);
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
        [positionId, electionId, m.id, proposer.id],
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
         VALUES ($1, $2, 'CANDIDATE', $3, 4, 'e2e-a')`,
        [electionId, positionId, id],
      );
    }
    for (const line of ["ABSTAIN", "SPOILT"]) {
      await client.query(
        `INSERT INTO paper_tally (election_id, position_id, line, votes, entered_by_user_id)
         VALUES ($1, $2, $3, 0, 'e2e-a')`,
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
    return { electionId, title, a, b };
  });
}

test("the committee creates the re-run for an official election's tie", async ({ page }) => {
  const tag = randomDigits(6);
  const tie = await declaredTie(tag);
  await signIn(page, ["ELECTION_COMMITTEE_MEMBER"], "Committee Member");
  await page.goto(`${ADMIN}/elections/${tie.electionId}`);
  await expect(page.getByText(/A re-run between them decides/)).toBeVisible();
  await expect(page.getByText(/A tie waits for its re-run/)).toBeVisible();
  await expectNoAxeViolations(page);

  await page.getByRole("button", { name: "Create the re-run for Chairperson" }).click();
  await expect(page.getByText(/Re-run created, with its nominations open/)).toBeVisible();
  const rerunTitle = `${tie.title}: Chairperson re-run`;
  await expect(page.getByRole("heading", { level: 1, name: rerunTitle })).toBeVisible();
  await expect(page.getByRole("link", { name: tie.title })).toBeVisible();
  elections.push(page.url().split("/elections/")[1]!.split("?")[0]!);
  // Only the tied candidates stand: no nominations.
  for (const name of [tie.a.name, tie.b.name]) {
    await expect(page.getByRole("button", { name: `Withdraw ${name}` })).toBeVisible();
  }
  await expect(page.getByRole("button", { name: /Withdraw/ })).toHaveCount(2);
  await expect(page.getByRole("link", { name: /Enter a nomination/ })).toHaveCount(0);
  // Its integrity report covers the time since the original's list was fixed; no list check.
  await expect(page.getByRole("link", { name: /Integrity report/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /List check/ })).toHaveCount(0);
  await expectNoAxeViolations(page);

  // The original links to it, and creates no second one.
  await page.getByRole("link", { name: tie.title }).click();
  await expect(page.getByRole("link", { name: rerunTitle })).toBeVisible();
  await expect(page.getByRole("button", { name: /Create the re-run/ })).toHaveCount(0);
});

test("the committee confirms a department's roster on its leader's signed list (#171)", async ({
  page,
}) => {
  const tag = randomDigits(6);
  const marked = await person(`Roster ${tag} Amani`);
  const unmarked = await person(`Roster ${tag} Baraka`);
  await declare([marked.id, unmarked.id], "G.F.S.");
  const title = `E2E department ${tag}`;

  await signIn(page, ["ELECTION_COMMITTEE_MEMBER"], "Committee Roster");
  await page.getByRole("link", { name: "Elections", exact: true }).click();
  await page.getByRole("link", { name: "New election" }).click();
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Who votes").selectOption({ label: "G.F.S." });
  await page.getByRole("button", { name: "Create election" }).click();
  await expect(page.getByText("Election created as a draft.")).toBeVisible();
  const electionId = new URL(page.url()).pathname.split("/").pop()!;
  elections.push(electionId);
  await page.getByLabel(/the list of voters is counted from now/).check();
  await page.getByRole("button", { name: "Open nominations" }).click();
  await expect(page.getByText("Nominations are open.", { exact: true })).toBeVisible();

  // The sheet: everyone who declared G.F.S. before nominations opened, names only.
  await page.getByRole("link", { name: /Roster and list check \(D58, D62\)/ }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Roster and list check: G.F.S." }),
  ).toBeVisible();
  await expect(page.getByRole("cell", { name: unmarked.name, exact: true })).toBeVisible();
  await expect(page.getByText(marked.fwoNumber)).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await expectNoAxeViolations(page);

  // The leader marked one of the two as belonging.
  await page.getByRole("checkbox", { name: `${marked.name}: belongs` }).check();
  await page.getByLabel("The department's leader", { exact: true }).check();
  await page.getByLabel("List code on the signed sheet").fill(await printedCode(page));
  await page.getByLabel("Their name").fill("Test Leader");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
  await page.getByLabel("Date signed").fill(today);
  await page.getByLabel(/This matches the signed list/).check();
  await page.getByRole("button", { name: "Record the list check" }).click();
  await expect(page.getByText(/Those marked as belonging are confirmed/)).toBeVisible();
  expect(page.url()).toBe(`${ADMIN}/elections/${electionId}/list?done=recorded`);
  await expect(page.getByText("Test Leader", { exact: true })).toBeVisible();

  const states = await asOwner(async (client) => {
    const { rows } = await client.query<{ member_id: string; state: string; on_list: boolean }>(
      `SELECT member_id, state, confirmed_in_election_id IS NOT DISTINCT FROM $2::uuid AS on_list
         FROM department_membership WHERE member_id = ANY($1)`,
      [[marked.id, unmarked.id], electionId],
    );
    return new Map(rows.map((r) => [r.member_id, r]));
  });
  expect(states.get(marked.id)).toMatchObject({ state: "CONFIRMED", on_list: true });
  expect(states.get(unmarked.id)).toMatchObject({ state: "DECLARED" });
});
