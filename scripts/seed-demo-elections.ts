/**
 * Seeds two synthetic pilot elections for demonstrating and rehearsing online voting (#32): one
 * for Jerusalem HBC and one for Zion Freretown HBC, the pilot's two HBCs (D37). Each gets the
 * HBC's five positions, twelve synthetic members, and accepted candidates, with the
 * Assistant Secretary unopposed so E3 shows. The elections are left in NOMINATIONS_CLOSED with
 * the voting window set. Next, an Election Committee Member enters the public key from the
 * ballot-keys tool and confirms its fingerprint (ADR 0004 §1), and then voting can open.
 *
 * Never for production. Every person it makes is invented: "Demo Member" names, FWO numbers
 * 990101–990112 and 990201–990212, phones +254700990101 onwards. Those phone numbers may belong
 * to real people: anyone who types one into the status check or the vote where SMS is live texts
 * a stranger, so use the demo members to show the screens, and vote with members whose phones
 * are your own. The script refuses a database whose host or name says production, names the
 * database it is about to change, and asks for the first part of its host (on Neon, the
 * endpoint id, which differs between staging and production) before it writes anything:
 *
 *   DATABASE_URL=<owner connection string of staging or a dev branch> pnpm testing:seed-elections
 *   DATABASE_URL=… pnpm testing:seed-elections --opens 2026-12-06T09:00+03:00 --closes 2026-12-06T17:00+03:00
 *   DATABASE_URL=… pnpm testing:seed-elections --remove
 *
 * `--remove` deletes the demo elections and everything in them (positions, candidates, cast and
 * shuffled ballots, office holders, electorates) and the demo members, so the demo can be run again. Their
 * audit entries stay with their values blanked, and one new entry records each run, as
 * `testing:remove-registration` does. It runs as the owner because the application may delete
 * none of these rows, by design.
 */
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client, type ClientBase } from "pg";

/** Every demo election's title starts with this, which is how `--remove` finds them. */
export const DEMO_TITLE_PREFIX = "Demo: ";
const ACTOR = "seed-demo-elections";

const HBCS = [
  { name: "Jerusalem", fwoBase: 990100 },
  { name: "Zion Freretown", fwoBase: 990200 },
] as const;
const MEMBERS_PER_HBC = 12;

/**
 * Candidates per position, in the HBC template's order (D55). Members 1–10 of each HBC stand;
 * member 11 nominates and member 12 seconds.
 */
const CANDIDATES_PER_POSITION = [3, 2, 2, 1, 2];

const DEMO_FWO = (fwo: string) => /^99(01|02)(0[1-9]|1[0-2])$/.test(fwo);

export interface Window {
  opensAt: Date;
  closesAt: Date;
}

export interface Seeded {
  elections: number;
  members: number;
  candidates: number;
}

async function audit(
  client: ClientBase,
  action: string,
  entityType: string,
  entityId: string,
  after: Record<string, unknown>,
) {
  await client.query(
    `INSERT INTO audit_entry (actor_type, actor_id, action, entity_type, entity_id, after)
     VALUES ('SYSTEM', NULL, $1, $2, $3, $4)`,
    [action, entityType, entityId, JSON.stringify({ source: "script", ...after })],
  );
}

/**
 * Creates the demo members and elections. Run inside a transaction (the caller commits). Throws,
 * changing nothing, if demo elections are already there or a demo FWO number is taken.
 */
export async function seedDemoElections(client: ClientBase, window: Window): Promise<Seeded> {
  if (!(window.closesAt > window.opensAt)) {
    throw new Error("The voting window must close after it opens. Nothing was seeded.");
  }
  const existing = await client.query(`SELECT 1 FROM election WHERE starts_with(title, $1)`, [
    DEMO_TITLE_PREFIX,
  ]);
  if (existing.rowCount) {
    throw new Error(
      "Demo elections are already there. Run with --remove first to start again. Nothing was seeded.",
    );
  }

  let members = 0;
  let candidates = 0;
  for (const hbc of HBCS) {
    const { rows: hbcRows } = await client.query<{ id: string }>(
      "SELECT id FROM hbc WHERE name = $1",
      [hbc.name],
    );
    const hbcId = hbcRows[0]?.id;
    if (!hbcId) throw new Error(`No HBC is named ${hbc.name}. Nothing was seeded.`);

    const memberIds: string[] = [];
    for (let n = 1; n <= MEMBERS_PER_HBC; n++) {
      const fwo = String(hbc.fwoBase + n);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO member (fwo_number, full_name, phone_e164, language, created_at)
         VALUES ($1, $2, $3, 'en', now() - interval '1 day') RETURNING id`,
        [fwo, `Demo Member ${hbc.name} ${String(n).padStart(2, "0")}`, `+254700${fwo}`],
      );
      const memberId = rows[0]!.id;
      // Members since yesterday: the electorate takes members approved before nominations open
      // (D22), in their HBC as at that moment (D54), which in this transaction is now().
      await client.query(
        `INSERT INTO member_hbc_assignment (member_id, hbc_id, valid_from)
         VALUES ($1, $2, now() - interval '1 day')`,
        [memberId, hbcId],
      );
      await audit(client, "member.seed_demo", "member", memberId, { hbc: hbc.name });
      memberIds.push(memberId);
    }
    members += memberIds.length;

    // The triggers run the lifecycle as for any election: created as DRAFT, positions added,
    // nominations opened and entered, the window set, nominations closed.
    const { rows: electionRows } = await client.query<{ id: string }>(
      `INSERT INTO election (is_pilot, title, scope_type, hbc_id, created_by_user_id)
       VALUES (true, $1, 'HBC', $2, $3) RETURNING id`,
      [`${DEMO_TITLE_PREFIX}${hbc.name} HBC pilot`, hbcId, ACTOR],
    );
    const electionId = electionRows[0]!.id;
    const { rows: positions } = await client.query<{ id: string; title: string }>(
      `INSERT INTO position (election_id, title, sort_order)
       SELECT $1, title, ord FROM unnest($2::text[]) WITH ORDINALITY AS t(title, ord)
       RETURNING id, title`,
      [
        electionId,
        ["Chairperson", "Vice Chairperson", "Secretary", "Assistant Secretary", "Treasurer"],
      ],
    );
    await client.query(`UPDATE election SET status = 'NOMINATIONS_OPEN' WHERE id = $1`, [
      electionId,
    ]);
    let next = 0;
    for (const [i, position] of positions.entries()) {
      for (let c = 0; c < CANDIDATES_PER_POSITION[i]!; c++) {
        await client.query(
          `INSERT INTO candidate (position_id, election_id, member_id, source,
                                  nominated_by_member_id, seconded_by_member_id, status,
                                  entered_by_user_id)
           VALUES ($1, $2, $3, 'PRE', $4, $5, 'ACCEPTED', $6)`,
          [position.id, electionId, memberIds[next++], memberIds[10], memberIds[11], ACTOR],
        );
        candidates++;
      }
    }
    await client.query(
      `UPDATE election SET voting_opens_at = $2, voting_closes_at = $3 WHERE id = $1`,
      [electionId, window.opensAt, window.closesAt],
    );
    // D58: the HBC's list is checked before nominations close (#139). A synthetic signer.
    await client.query(
      `INSERT INTO election_list_check (election_id, signer_name, signer_role, signed_on,
                                        recorded_by_user_id)
       VALUES ($1, 'Demo Signer', 'HBC_CHAIR', (now() AT TIME ZONE 'Africa/Nairobi')::date, $2)`,
      [electionId, ACTOR],
    );
    await client.query(`UPDATE election SET status = 'NOMINATIONS_CLOSED' WHERE id = $1`, [
      electionId,
    ]);
    await audit(client, "election.seed_demo", "election", electionId, {
      hbc: hbc.name,
      positions: positions.length,
      candidates: next,
    });
  }
  return { elections: HBCS.length, members, candidates };
}

export interface Removed {
  elections: number;
  members: number;
}

/**
 * Deletes the demo elections and the demo members, and blanks their audit values. Run inside a
 * transaction (the caller commits). A demo member something else still refers to (a staff
 * grant, a registration) makes it throw, changing nothing.
 */
export async function removeDemoElections(client: ClientBase): Promise<Removed> {
  const { rows: elections } = await client.query<{ id: string }>(
    `SELECT id FROM election WHERE starts_with(title, $1) FOR UPDATE`,
    [DEMO_TITLE_PREFIX],
  );
  const electionIds = elections.map((e) => e.id);
  const { rows: found } = await client.query<{ id: string; fwo_number: string }>(
    `SELECT id, fwo_number FROM member
      WHERE starts_with(full_name, 'Demo Member ') AND source_registration_id IS NULL
        AND import_id IS NULL
      FOR UPDATE`,
  );
  const memberIds = found.filter((m) => DEMO_FWO(m.fwo_number)).map((m) => m.id);

  const { rows: candidateRows } = await client.query<{ id: string }>(
    "SELECT id FROM candidate WHERE election_id = ANY($1)",
    [electionIds],
  );
  const candidateIds = candidateRows.map((c) => c.id);

  for (const table of [
    "election_complaint",
    "position_totals",
    "election_turnout",
    "ballot_cast",
    "ballot",
    "office_holder",
    "online_tally",
    "paper_tally",
    "pilot_paper_checkin",
    "voter_participation",
    "electorate_entry",
    "election_list_removal",
    "election_list_check",
    "candidate",
    "position",
  ]) {
    await client.query(`DELETE FROM ${table} WHERE election_id = ANY($1)`, [electionIds]);
  }
  await client.query("DELETE FROM election WHERE id = ANY($1)", [electionIds]);
  await client.query("DELETE FROM phone_change_request WHERE member_id = ANY($1)", [memberIds]);
  await client.query("DELETE FROM department_membership WHERE member_id = ANY($1)", [memberIds]);
  await client.query("DELETE FROM member_hbc_assignment WHERE member_id = ANY($1)", [memberIds]);
  await client.query("DELETE FROM member WHERE id = ANY($1)", [memberIds]);

  await client.query(
    `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
      WHERE (entity_type = 'election' AND entity_id = ANY($1))
         OR (entity_type = 'member' AND entity_id = ANY($2))
         OR (entity_type = 'candidate' AND entity_id = ANY($3))`,
    [electionIds, memberIds, candidateIds],
  );
  for (const electionId of electionIds) {
    await audit(client, "election.remove_demo", "election", electionId, {});
  }
  return { elections: electionIds.length, members: memberIds.length };
}

/** Refuses a database that looks like production. A guard against slips, not a proof. */
export function refuseProduction(url: URL): void {
  const target = `${url.hostname}/${url.pathname.slice(1)}`;
  if (/prod/i.test(target)) {
    throw new Error("That database looks like production. Demo data never goes there.");
  }
}

function argument(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing a value after ${flag}.`);
  return value;
}

function date(flag: string, fallback: string): Date {
  const value = new Date(argument(flag) ?? fallback);
  if (Number.isNaN(value.getTime())) throw new Error(`${flag} isn't a date and time.`);
  return value;
}

function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("Run this in a terminal: it asks you to confirm.");
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main(): Promise<void> {
  // Deliberately not read from .env: the target must be given on purpose.
  const ownerUrl = process.env.DATABASE_URL;
  if (!ownerUrl) {
    throw new Error("DATABASE_URL (the owner connection string) is not set in this shell.");
  }
  const remove = process.argv.includes("--remove");
  // The demo day by default, Nairobi time.
  const window = {
    opensAt: date("--opens", "2026-12-06T09:00:00+03:00"),
    closesAt: date("--closes", "2026-12-06T17:00:00+03:00"),
  };
  const target = new URL(ownerUrl);
  refuseProduction(target);
  const database = target.pathname.slice(1);
  process.stderr.write(
    remove
      ? `Removing the demo elections and demo members from database "${database}" on ${target.hostname}.\n`
      : `Seeding two demo pilot elections into database "${database}" on ${target.hostname},\n` +
          `voting ${window.opensAt.toISOString()} to ${window.closesAt.toISOString()}.\n`,
  );
  const endpoint = target.hostname.split(".")[0]!;
  if ((await ask("Type the first part of the host shown above to confirm: ")) !== endpoint) {
    throw new Error("That doesn't match the host. Nothing was changed.");
  }
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      const message = remove
        ? await removeDemoElections(client).then(
            (r) => `Removed ${r.elections} demo elections and ${r.members} demo members.`,
          )
        : await seedDemoElections(client, window).then(
            (s) =>
              `Seeded ${s.elections} elections, ${s.members} members and ${s.candidates} ` +
              "candidates. Next: an Election Committee Member enters each election's public " +
              "key and confirms its fingerprint.",
          );
      await client.query("COMMIT");
      process.stderr.write(`${message}\n`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
