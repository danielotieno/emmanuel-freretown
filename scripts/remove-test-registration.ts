/**
 * Removes one test registration completely, so the tester can register again with the same phone
 * and FWO number. For testing only: before registration opens, and for the registrations staff
 * and reviewers make to try the system. It is not how a real member's record is closed (that is
 * the status change on their record, and D45's removal a year later).
 *
 * The application can't do this, by design: its database login may not delete a registration, a
 * decision or an audit entry. So it runs on a trusted machine with the owner's connection string,
 * names the registration by its reference (never by a name or a phone number, which would stay
 * in the shell's history), shows what it found (status, channel, date, whether a member was
 * approved from it) and asks for the reference a second time before it does anything:
 *
 *   DATABASE_URL=<owner connection string> pnpm testing:remove-registration --reference REG-7K3M9
 *
 * In one transaction it deletes the registration, its revisions, departments, decisions and
 * verification evidence, the SMS queued about it, the phone challenges of its phone numbers,
 * and, if it was approved, the member created from it with their HBC and department history.
 * The audit entries about the registration and that member stay, as every audit entry does, but
 * their values are blanked (as retention redaction blanks them), and one new entry records the
 * removal. Nothing personal is printed or logged.
 *
 * What it leaves: the rate-limit counters (they hold no readable phone number and empty within
 * the hour), and the "shares an FWO number" or "shares a phone" flag on another registration
 * that was flagged because of this one.
 */
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client, type ClientBase } from "pg";

const REFERENCE = /^REG-[2-9A-HJ-NP-Z]{5}$/;

export interface Removed {
  registrationId: string;
  /** Whether an approved registration's member was removed with it. */
  member: boolean;
}

/**
 * Removes the registration with this reference and everything made from it. Run inside a
 * transaction (the caller commits). Throws, changing nothing, if there is no such registration
 * or if its member has since been used as the source of something this script doesn't remove.
 */
export async function removeTestRegistration(
  client: ClientBase,
  reference: string,
): Promise<Removed> {
  if (!REFERENCE.test(reference)) {
    throw new Error("That isn't a registration reference (for example REG-7K3M9).");
  }
  const found = await client.query<{ id: string }>(
    "SELECT id FROM registration WHERE reference = $1 FOR UPDATE",
    [reference],
  );
  const registrationId = found.rows[0]?.id;
  if (!registrationId) throw new Error("No registration has that reference. Nothing was removed.");

  const members = await client.query<{ id: string }>(
    "SELECT id FROM member WHERE source_registration_id = $1 FOR UPDATE",
    [registrationId],
  );
  const memberIds = members.rows.map((m) => m.id);

  // The phone numbers this registration ever carried: their challenges go too.
  const phones = await client.query<{ phone_e164: string }>(
    `SELECT phone_e164 FROM registration_revision
      WHERE registration_id = $1 AND phone_e164 IS NOT NULL
      UNION
     SELECT phone_e164 FROM verification_evidence
      WHERE registration_id = $1 AND phone_e164 IS NOT NULL`,
    [registrationId],
  );
  await client.query("DELETE FROM phone_challenge WHERE phone_e164 = ANY($1)", [
    phones.rows.map((p) => p.phone_e164),
  ]);
  await client.query("DELETE FROM sms_outbox WHERE params->>'reference' = $1", [reference]);

  await client.query("DELETE FROM verification_evidence WHERE registration_id = $1", [
    registrationId,
  ]);
  await client.query("DELETE FROM registration_decision WHERE registration_id = $1", [
    registrationId,
  ]);
  await client.query("DELETE FROM registration_revision_department WHERE registration_id = $1", [
    registrationId,
  ]);
  await client.query("DELETE FROM phone_change_request WHERE member_id = ANY($1)", [memberIds]);
  await client.query("DELETE FROM department_membership WHERE member_id = ANY($1)", [memberIds]);
  await client.query("DELETE FROM member_hbc_assignment WHERE member_id = ANY($1)", [memberIds]);
  // The registration names its member and its current revision, and both name the
  // registration: one statement removes all three, and the foreign keys are checked at its end.
  await client.query(
    `WITH gone_member AS (DELETE FROM member WHERE id = ANY($2)),
          gone_revision AS (DELETE FROM registration_revision WHERE registration_id = $1)
     DELETE FROM registration WHERE id = $1`,
    [registrationId, memberIds],
  );

  // Audit entries are never deleted. Their values go, as retention redaction takes them, and
  // one entry says what happened, with no personal data.
  await client.query(
    `UPDATE audit_entry SET before = NULL, after = NULL, redacted_at = now()
      WHERE (entity_type = 'registration' AND entity_id = $1)
         OR (entity_type = 'member' AND entity_id = ANY($2))`,
    [registrationId, memberIds],
  );
  await client.query(
    `INSERT INTO audit_entry (actor_type, actor_id, action, entity_type, entity_id, after)
     VALUES ('SYSTEM', NULL, 'registration.remove_test', 'registration', $1, $2)`,
    [registrationId, JSON.stringify({ source: "script", member: memberIds.length > 0 })],
  );
  return { registrationId, member: memberIds.length > 0 };
}

/**
 * The registration in a line for the person about to remove it: its status, how it was made, the
 * day it was received (in Nairobi) and whether a member was approved from it. Never a name, a
 * phone number or an FWO number. Null when no registration has the reference.
 */
export async function describeRegistration(
  client: ClientBase,
  reference: string,
): Promise<string | null> {
  if (!REFERENCE.test(reference)) return null;
  const { rows } = await client.query<{
    status: string;
    channel: string;
    received: string;
    member: boolean;
  }>(
    `SELECT r.status, r.channel,
            to_char(r.created_at AT TIME ZONE 'Africa/Nairobi', 'DD Mon YYYY') AS received,
            EXISTS (SELECT 1 FROM member m WHERE m.source_registration_id = r.id) AS member
       FROM registration r WHERE r.reference = $1`,
    [reference],
  );
  const r = rows[0];
  if (!r) return null;
  return [
    `status ${r.status}`,
    r.channel === "SELF" ? "registered online" : "registered at the desk",
    `received ${r.received}`,
    r.member ? "a member was approved from it and goes too" : "no member was approved from it",
  ].join(", ");
}

function argument(flag: string): string {
  const i = process.argv.indexOf(flag);
  const value = i >= 0 ? process.argv[i + 1] : undefined;
  if (!value || value.startsWith("--")) throw new Error(`Missing ${flag}.`);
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
    throw new Error(
      "DATABASE_URL (the owner connection string) is not set in this shell. Nothing was removed.",
    );
  }
  const reference = argument("--reference").toUpperCase();
  const target = new URL(ownerUrl);
  process.stderr.write(
    `Removing test registration ${reference} from database "${target.pathname.slice(1)}" on ` +
      `${target.hostname}.\nThis deletes it and any member approved from it, and can't be undone.\n` +
      "Use it for test registrations only, never for a real member's record.\n",
  );
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  let removed: Removed;
  try {
    // What is about to go, with nothing personal, so a wrong reference is caught before it is.
    const facts = await describeRegistration(client, reference);
    if (!facts) throw new Error("No registration has that reference. Nothing was removed.");
    process.stderr.write(`It is: ${facts}.\n`);
    if ((await ask("Type the reference again to confirm: ")).toUpperCase() !== reference) {
      throw new Error("The references don't match. Nothing was removed.");
    }
    await client.query("BEGIN");
    try {
      removed = await removeTestRegistration(client, reference);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
  process.stderr.write(
    `Removed ${reference}${removed.member ? " and the member approved from it" : ""}. ` +
      "They can register again.\n",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
