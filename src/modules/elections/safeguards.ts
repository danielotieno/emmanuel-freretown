import { asc, eq, sql } from "drizzle-orm";
import { safeQuery, SafeDatabaseError, type DbOrTx } from "../../db";
import {
  departmentMembership,
  election,
  electionListCheck,
  electionListRemoval,
  member,
} from "../../db/schema";
import * as audit from "../audit";
import { confirmDepartmentPeriods } from "../membership";
import {
  lockElection,
  Refused,
  run,
  staff,
  summary,
  UUID,
  type ElectionActor,
  type ElectionResult,
  type ElectionSummary,
} from "./admin";
import { mayDo } from "./rules";

/**
 * Election safeguards on the committee's side (#139, D58, D62, database-design.md §7.11): the
 * HBC's or department's printed list of names, the record of its check on paper before the
 * freeze, and the integrity report before voting opens. A department's roster is confirmed on
 * the same signed sheet (#171). Election Committee Members only: D62 gives this to no one else,
 * a Super Administrator included. The phone-change hold is the membership module's.
 */

/** Who may sign an HBC's or a department's list (D58, D62), by the election's scope. */
export const SIGNER_ROLES = {
  HBC: ["HBC_CHAIR", "ALL_HBC_CHAIR", "COMMITTEE_MEMBER"],
  DEPARTMENT: ["DEPARTMENT_LEADER", "PATRON_OR_MATRON", "COMMITTEE_MEMBER"],
} as const;
export type SignerRole = (typeof electionListCheck.$inferSelect)["signerRole"];

/**
 * Whether an election has a list check: HBC and department elections; not the parish (D58), and
 * not a re-run, whose electorate is its parent's, already checked (D77).
 */
export function hasListCheck(e: Pick<ElectionSummary, "scopeType" | "kind">): boolean {
  return e.kind === "REGULAR" && (e.scopeType === "HBC" || e.scopeType === "DEPARTMENT");
}

/** A calendar day in Nairobi, as `YYYY-MM-DD`. */
export function nairobiDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

export interface ListCheck {
  signerName: string;
  signerRole: SignerRole;
  /** `YYYY-MM-DD`. */
  signedOn: string;
  recordedByUserId: string;
  recordedAt: Date;
  /** Who the signer marked as not belonging, by name; null once D45 removed it. */
  removed: { memberId: string; name: string | null }[];
  /**
   * A department election: how many members this signed list confirmed (#171, D62). Null for an
   * HBC election, which confirms no one.
   */
  confirmed: number | null;
}

export interface ElectionList {
  election: ElectionSummary;
  /**
   * The names to check, numbered in name order: an HBC election, everyone the electorate would
   * hold now; a department election, everyone who declared the department before nominations
   * opened (#171, D54, D62). Only while nominations are open, null otherwise. Every time it is
   * returned, it is audited as a print.
   */
  rows: { number: number; memberId: string; name: string | null }[] | null;
  /**
   * The list code (`listCode`), printed on the sheet with the rows and typed back from the signed
   * sheet when it is recorded: null when there are no rows.
   */
  code: string | null;
  /** The list check, once recorded; null before, and after D51's removal. */
  check: ListCheck | null;
}

/** The list check recorded for an election, with who it removed and, for a department, confirmed. */
async function readListCheck(
  db: DbOrTx,
  e: { id: string; scopeType: string },
): Promise<ListCheck | null> {
  const electionId = e.id;
  const [check] = await safeQuery(() =>
    db.select().from(electionListCheck).where(eq(electionListCheck.electionId, electionId)),
  );
  if (!check) return null;
  const removed = await safeQuery(() =>
    db
      .select({ memberId: electionListRemoval.memberId, name: member.fullName })
      .from(electionListRemoval)
      .innerJoin(member, eq(member.id, electionListRemoval.memberId))
      .where(eq(electionListRemoval.electionId, electionId))
      .orderBy(asc(member.fullName), asc(member.id)),
  );
  let confirmed: number | null = null;
  if (e.scopeType === "DEPARTMENT") {
    const [row] = await safeQuery(() =>
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(departmentMembership)
        .where(eq(departmentMembership.confirmedInElectionId, electionId)),
    );
    confirmed = row?.n ?? 0;
  }
  return {
    signerName: check.signerName,
    signerRole: check.signerRole,
    signedOn: check.signedOn,
    recordedByUserId: check.recordedByUserId,
    recordedAt: check.recordedAt,
    removed,
    confirmed,
  };
}

/** A row of the list, with what the entry needs: a department period and its state. */
interface ListRow {
  number: number;
  memberId: string;
  name: string | null;
  /** A department election's: the period that covers nominations opening; null for an HBC. */
  period: { id: string; state: "DECLARED" | "CONFIRMED" } | null;
}

/**
 * The list now, numbered in name order (ties by id). An HBC election: as `electorate_members()`
 * gives it. A department election (#171, D62): every member who declared the department before
 * nominations opened, that is with a period of it covering that moment that is CONFIRMED, or
 * DECLARED and still open (one closed since can't be confirmed), created before then and ACTIVE
 * or INACTIVE (D22, D71), less anyone the list check removed (database-design.md §7.11).
 */
async function currentList(db: DbOrTx, e: { id: string; scopeType: string }): Promise<ListRow[]> {
  if (e.scopeType === "DEPARTMENT") {
    const { rows } = await safeQuery(() =>
      db.execute<{
        number: number;
        member_id: string;
        name: string | null;
        period_id: string;
        state: "DECLARED" | "CONFIRMED";
      }>(
        sql`SELECT (row_number() OVER (ORDER BY m.full_name, m.id))::int AS number,
                   m.id::text AS member_id, m.full_name AS name, d.id::text AS period_id, d.state
              FROM public.election e
              JOIN public.department_membership d
                ON d.department_id = e.department_id
               AND d.valid_from <= e.nominations_opened_at
               AND (d.valid_to IS NULL OR d.valid_to > e.nominations_opened_at)
               AND (d.state = 'CONFIRMED' OR d.valid_to IS NULL)
              JOIN public.member m
                ON m.id = d.member_id
               AND m.created_at < e.nominations_opened_at
               AND m.status IN ('ACTIVE', 'INACTIVE')
             WHERE e.id = ${e.id}::uuid
               AND NOT EXISTS (SELECT 1 FROM public.election_list_removal r
                                WHERE r.election_id = e.id AND r.member_id = m.id)
             ORDER BY number`,
      ),
    );
    return rows.map((r) => ({
      number: r.number,
      memberId: r.member_id,
      name: r.name,
      period: { id: r.period_id, state: r.state },
    }));
  }
  const { rows } = await safeQuery(() =>
    db.execute<{ number: number; member_id: string; name: string | null }>(
      sql`SELECT (row_number() OVER (ORDER BY m.full_name, m.id))::int AS number,
                 m.id::text AS member_id, m.full_name AS name
            FROM public.electorate_members(${e.id}::uuid) x
            JOIN public.member m ON m.id = x.member_id
           ORDER BY number`,
    ),
  );
  return rows.map((r) => ({ number: r.number, memberId: r.member_id, name: r.name, period: null }));
}

/**
 * A short code for the list exactly as numbered: the first four bytes of the SHA-256 of its
 * member ids in row order, as `XXXX-XXXX`. It is printed on the sheet and typed back from the
 * signed sheet when the check is recorded, so a list that changed since it was printed (a row
 * gone, a name moved) is refused rather than entered against the wrong row numbers (#171, D62).
 * Ids only: the code says nothing about anyone.
 */
async function listCode(memberIds: readonly string[]): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(memberIds.join("\n")),
  );
  const hex = [...new Uint8Array(digest).slice(0, 4)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

/** What was typed for a list code, as `listCode` writes it: case, spaces and dashes ignored. */
function typedCode(input: string): string {
  const hex = input.toUpperCase().replace(/[\s-]/g, "");
  return /^[0-9A-F]{8}$/.test(hex) ? `${hex.slice(0, 4)}-${hex.slice(4)}` : "";
}

/**
 * An HBC's or department's list for the list check (D58, D62): while nominations are open, the
 * names to check (`currentList`), names only, never a phone or FWO number, each with the row
 * number the entry form repeats. Opening it is the print: `election.print_list` is written, with
 * the count, before the names are returned. With it, the list check once recorded.
 */
export async function getElectionList(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ list: ElectionList }>> {
  return run(db, actor, "safeguards", async (tx) => {
    if (!UUID.test(electionId)) throw new Refused("not_found");
    const [row] = await safeQuery(() =>
      tx.select().from(election).where(eq(election.id, electionId)),
    );
    if (!row) throw new Refused("not_found");
    if (!hasListCheck(row)) throw new Refused("wrong_status");
    const rows =
      row.status === "NOMINATIONS_OPEN"
        ? (await currentList(tx, row)).map(({ number, memberId, name }) => ({
            number,
            memberId,
            name,
          }))
        : null;
    if (rows) {
      await audit.write(tx, {
        actor: staff(actor),
        action: "election.print_list",
        entityType: "election",
        entityId: row.id,
        after: { names: rows.length },
        requestId: actor.requestId,
      });
    }
    const code = rows ? await listCode(rows.map((r) => r.memberId)) : null;
    return {
      list: { election: summary(row), rows, code, check: await readListCheck(tx, row) },
    };
  });
}

export type ListCheckField =
  "listCode" | "signerName" | "signerRole" | "signedOn" | "removed" | "belongs" | "confirm";

export type ListCheckResult =
  | ElectionResult<{ removed: number; confirmed: number }>
  | { ok: false; reason: "invalid"; fields: ListCheckField[] };

/** The signer's name: NFC, trimmed, single spaces, 2–120 characters, no control characters. */
function checkSignerName(input: string): string | null {
  const value = input.normalize("NFC").trim().replace(/\s+/g, " ");
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const length = [...value].length;
  return length >= 2 && length <= 120 ? value : null;
}

/** A real day as YYYY-MM-DD: 2026-11-31 is not one, though `Date.parse` accepts it. */
export function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/**
 * Records the list check (D58, D62), once, while nominations are open: who signed and as what,
 * and the date they signed. An HBC election: whoever they marked as not belonging, each of whom
 * must be on the list, leaves the electorate (`electorate_members`). A department election
 * (#171): the leader marks who belongs, on the same sheet. `listCode` is the code printed on the
 * signed sheet, and must be the list's now (`listCode`), so ticks are never entered against row
 * numbers that moved since it was printed. `listedMemberIds` are the rows the
 * form showed, and must be the list now: the code already catches nearly every change, and this
 * also catches a list that changed after the page was opened and then changed back, so no one
 * is left out by a row the committee member never saw. Each ticked member whose period is DECLARED is confirmed in place, naming this list
 * check (`confirmed_in_election_id`); each unticked member already CONFIRMED is removed as an
 * HBC's are; an unticked DECLARED member stays declared, so doesn't vote (BR-05).
 *
 * Writes `election.record_list_check` (the role, the date, how many were removed and, for a
 * department, confirmed: never the signer's name, which goes with the electorate, D62), an
 * `election.list_removal` per member removed and, through the membership module, a
 * `member.confirm_department` per member confirmed, in the same transaction (rule 4). The record
 * is final.
 */
export async function recordListCheck(
  db: DbOrTx,
  actor: ElectionActor,
  input: {
    electionId: string;
    signerName: string;
    signerRole: string;
    signedOn: string;
    /** The list code printed on the signed sheet. */
    listCode: string;
    /** An HBC election: who the signer marked as not belonging. */
    removeMemberIds?: readonly string[];
    /** A department election: who the signer marked as belonging (#171). */
    belongMemberIds?: readonly string[];
    /** A department election: every row the form showed, ticked or not (#171). */
    listedMemberIds?: readonly string[];
    /** The committee member's tick that this matches the signed sheet, and is final. */
    confirm: boolean;
  },
): Promise<ListCheckResult> {
  if (!mayDo(actor.grants, "safeguards")) return { ok: false, reason: "forbidden" };
  const marked = {
    removed: [...new Set(input.removeMemberIds ?? [])],
    belongs: [...new Set(input.belongMemberIds ?? [])],
    listed: [...new Set(input.listedMemberIds ?? [])],
  };
  let invalid: ListCheckField[] = [];
  const result = await run(db, actor, "safeguards", async (tx) => {
    const current = await lockElection(tx, input.electionId);
    if (!hasListCheck(current) || current.status !== "NOMINATIONS_OPEN") {
      throw new Refused("wrong_status");
    }
    const [already] = await safeQuery(() =>
      tx
        .select({ id: electionListCheck.electionId })
        .from(electionListCheck)
        .where(eq(electionListCheck.electionId, current.id)),
    );
    if (already) throw new Refused("already_recorded");

    const department = current.scopeType === "DEPARTMENT";
    const signerName = checkSignerName(input.signerName);
    const roles: readonly string[] = SIGNER_ROLES[current.scopeType as "HBC" | "DEPARTMENT"];
    const signerRole = roles.includes(input.signerRole) ? (input.signerRole as SignerRole) : null;
    const today = nairobiDay(new Date());
    const opened = nairobiDay(current.nominationsOpenedAt!);
    const signedOn =
      isCalendarDay(input.signedOn) && input.signedOn >= opened && input.signedOn <= today
        ? input.signedOn
        : null;
    const list = await currentList(tx, current);
    const onList = new Map(list.map((r) => [r.memberId, r]));
    const allListed = (ids: string[]) => ids.every((id) => UUID.test(id) && onList.has(id));
    const shown = new Set(marked.listed);
    const codeMatches = typedCode(input.listCode) === (await listCode(list.map((r) => r.memberId)));
    // A department: the rows shown are the list now, and every tick is one of them. An HBC:
    // every removal is on the list, and nothing is ticked as belonging.
    const marksValid = department
      ? marked.removed.length === 0 &&
        marked.listed.length === list.length &&
        allListed(marked.listed) &&
        marked.belongs.every((id) => shown.has(id))
      : marked.belongs.length === 0 && marked.listed.length === 0 && allListed(marked.removed);
    invalid = [
      ...(codeMatches ? [] : (["listCode"] as const)),
      ...(signerName ? [] : (["signerName"] as const)),
      ...(signerRole ? [] : (["signerRole"] as const)),
      ...(signedOn ? [] : (["signedOn"] as const)),
      ...(marksValid ? [] : ([department ? "belongs" : "removed"] as const)),
      ...(input.confirm ? [] : (["confirm"] as const)),
    ];
    if (invalid.length > 0) throw new Refused("invalid");

    const belongs = new Set(marked.belongs);
    const removeIds = department
      ? list
          .filter((r) => r.period!.state === "CONFIRMED" && !belongs.has(r.memberId))
          .map((r) => r.memberId)
      : marked.removed;
    const confirmations = department
      ? list.filter((r) => r.period!.state === "DECLARED" && belongs.has(r.memberId))
      : [];

    try {
      await safeQuery(() =>
        tx.insert(electionListCheck).values({
          electionId: current.id,
          signerName: signerName!,
          signerRole: signerRole!,
          signedOn: signedOn!,
          recordedByUserId: actor.userId,
        }),
      );
    } catch (error) {
      // The guard's date check by the database clock, at midnight in Nairobi.
      if (error instanceof SafeDatabaseError && error.sqlState === "23514") {
        invalid = ["signedOn"];
        throw new Refused("invalid");
      }
      throw error;
    }
    // In place, by the membership module (§4): one that changed since the list was read leaves
    // the count short, and nothing is recorded.
    if (department && confirmations.length > 0) {
      let confirmed: number;
      try {
        confirmed = await confirmDepartmentPeriods(tx, {
          actor: staff(actor),
          departmentId: current.departmentId!,
          electionId: current.id,
          periodIds: confirmations.map((r) => r.period!.id),
          requestId: actor.requestId,
        });
      } catch (error) {
        // The guard: a ticked member's record changed since the list was read (marked deceased,
        // say). The list changed, so nothing is recorded.
        if (error instanceof SafeDatabaseError && error.sqlState === "23514") {
          invalid = ["belongs"];
          throw new Refused("invalid");
        }
        throw error;
      }
      if (confirmed !== confirmations.length) {
        invalid = ["belongs"];
        throw new Refused("invalid");
      }
    }
    if (removeIds.length > 0) {
      await safeQuery(() =>
        tx
          .insert(electionListRemoval)
          .values(removeIds.map((memberId) => ({ electionId: current.id, memberId }))),
      );
    }
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.record_list_check",
      entityType: "election",
      entityId: current.id,
      after: {
        signerRole: signerRole!,
        signedOn: signedOn!,
        removed: removeIds.length,
        ...(department ? { confirmed: confirmations.length } : {}),
      },
      requestId: actor.requestId,
    });
    for (const memberId of removeIds) {
      await audit.write(tx, {
        actor: staff(actor),
        action: "election.list_removal",
        entityType: "election",
        entityId: current.id,
        after: { memberId },
        requestId: actor.requestId,
      });
    }
    return { removed: removeIds.length, confirmed: confirmations.length };
  });
  if (!result.ok && result.reason === "invalid")
    return { ok: false, reason: "invalid", fields: invalid };
  return result;
}

// ---------------------------------------------------------------- the integrity report (D58)

/** A count per staff user, by their id. */
export interface PerStaff {
  userId: string;
  count: number;
}

export interface IntegrityReport {
  election: ElectionSummary;
  /** 30 days before nominations opened. */
  from: Date;
  /** The freeze, or now while nominations are open (`frozen` false). */
  until: Date;
  frozen: boolean;
  /** Registrations approved, and by whom (D58: approvals per staff user). */
  approvals: number;
  approvalsByStaff: PerStaff[];
  /** Members imported from the parish list (D47). */
  imports: number;
  /** An HBC election: transfers into and out of the HBC; the parish: all transfers; a department: none. */
  hbcTransfers: { into: number; outOf: number | null } | null;
  /** A department election, or the parish (every department); an HBC election: none. */
  departments: {
    declared: number;
    ended: number;
    confirmed: number;
    confirmationsByCommitteeMember: PerStaff[];
  } | null;
  phoneChanges: {
    /** Applied: edited directly, or approved. */
    applied: number;
    /** Held for approval (D58), by what became of them. */
    requested: number;
    approved: number;
    rejected: number;
    withdrawn: number;
    pending: number;
  };
}

/**
 * The integrity report for one election (D58): from 30 days before its nominations opened until
 * its electorate was frozen (or now, while nominations are open), both ends included; for a
 * re-run, from when its original's electorate was frozen, since it votes on that list and the
 * original's report ends there (D77). Counts only, never a member's
 * name. "For that HBC, department or the parish" counts members with a period of that HBC, or a
 * membership of that department, at any time in the window; for the parish, every member.
 * Election Committee Members only, from nominations open until D51's removal.
 */
export async function getIntegrityReport(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ report: IntegrityReport }>> {
  if (!mayDo(actor.grants, "safeguards")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  const [row] = await safeQuery(() =>
    db.select().from(election).where(eq(election.id, electionId)),
  );
  if (!row) return { ok: false, reason: "not_found" };
  if (!row.nominationsOpenedAt || row.recordsRemovedAt)
    return { ok: false, reason: "wrong_status" };

  const { rows } = await safeQuery(() =>
    db.execute<{
      from_at: Date;
      until_at: Date;
      approvals_by_staff: PerStaff[];
      imports: number;
      transfers_into: number;
      transfers_out: number;
      declared: number;
      ended: number;
      confirmed: number;
      confirmations_by: PerStaff[];
      phone_applied: number;
      phone_requests: Record<string, number>;
    }>(sql`
      WITH w AS (
        -- A re-run's parent is declared, so its electorate was frozen (D77).
        SELECT CASE WHEN e.kind = 'RERUN' THEN p.nominations_closed_at
                    ELSE e.nominations_opened_at - interval '30 days' END AS from_at,
               coalesce(e.nominations_closed_at, now()) AS until_at,
               e.scope_type, e.hbc_id, e.department_id
          FROM public.election e
          LEFT JOIN public.election p ON p.id = e.parent_election_id
         WHERE e.id = ${row.id}::uuid
      ), scoped AS (
        SELECT m.id, m.created_at, m.import_id, m.source_registration_id
          FROM public.member m, w
         WHERE CASE w.scope_type
                 WHEN 'PARISH' THEN true
                 WHEN 'HBC' THEN EXISTS (
                   SELECT 1 FROM public.member_hbc_assignment a
                    WHERE a.member_id = m.id AND a.hbc_id = w.hbc_id
                      AND a.valid_from <= w.until_at
                      AND (a.valid_to IS NULL OR a.valid_to > w.from_at))
                 WHEN 'DEPARTMENT' THEN EXISTS (
                   SELECT 1 FROM public.department_membership d
                    WHERE d.member_id = m.id AND d.department_id = w.department_id
                      AND d.valid_from <= w.until_at
                      AND (d.valid_to IS NULL OR d.valid_to > w.from_at))
                 ELSE false
               END
      ), transfers AS (
        -- An HBC period that isn't the member's first starts with a transfer (FR-6, BR-04).
        SELECT a.hbc_id, a.valid_from AS at, 'into' AS way
          FROM public.member_hbc_assignment a
         WHERE EXISTS (SELECT 1 FROM public.member_hbc_assignment p
                        WHERE p.member_id = a.member_id AND p.valid_from < a.valid_from)
        UNION ALL
        SELECT a.hbc_id, a.valid_to, 'out' FROM public.member_hbc_assignment a
         WHERE a.valid_to IS NOT NULL
      ), units AS (
        SELECT d.* FROM public.department_membership d, w
         WHERE w.scope_type = 'PARISH' OR d.department_id = w.department_id
      )
      SELECT w.from_at, w.until_at,
        (SELECT coalesce(json_agg(json_build_object('userId', x.actor_user_id, 'count', x.n)
                                  ORDER BY x.n DESC, x.actor_user_id), '[]'::json)
           FROM (SELECT rd.actor_user_id, count(*)::int AS n
                   FROM public.registration_decision rd
                   JOIN scoped s ON s.source_registration_id = rd.registration_id
                  WHERE rd.action = 'APPROVE' AND rd.at >= w.from_at AND rd.at <= w.until_at
                  GROUP BY rd.actor_user_id) x) AS approvals_by_staff,
        (SELECT count(*)::int FROM scoped s
          WHERE s.import_id IS NOT NULL AND s.created_at >= w.from_at AND s.created_at <= w.until_at)
          AS imports,
        (SELECT count(*)::int FROM transfers t
          WHERE t.way = 'into' AND t.at >= w.from_at AND t.at <= w.until_at
            AND (w.scope_type = 'PARISH' OR t.hbc_id = w.hbc_id)) AS transfers_into,
        (SELECT count(*)::int FROM transfers t
          WHERE t.way = 'out' AND t.at >= w.from_at AND t.at <= w.until_at
            AND t.hbc_id = w.hbc_id) AS transfers_out,
        (SELECT count(*)::int FROM units d WHERE d.valid_from >= w.from_at AND d.valid_from <= w.until_at)
          AS declared,
        (SELECT count(*)::int FROM units d WHERE d.valid_to >= w.from_at AND d.valid_to <= w.until_at)
          AS ended,
        (SELECT count(*)::int FROM units d WHERE d.confirmed_at >= w.from_at AND d.confirmed_at <= w.until_at)
          AS confirmed,
        (SELECT coalesce(json_agg(json_build_object('userId', x.confirmed_by_user_id, 'count', x.n)
                                  ORDER BY x.n DESC, x.confirmed_by_user_id), '[]'::json)
           FROM (SELECT d.confirmed_by_user_id, count(*)::int AS n FROM units d
                  WHERE d.confirmed_at >= w.from_at AND d.confirmed_at <= w.until_at
                  GROUP BY d.confirmed_by_user_id) x) AS confirmations_by,
        (SELECT count(*)::int FROM public.audit_entry ae
          WHERE ae.entity_type = 'member'
            AND ae.entity_id IN (SELECT s.id::text FROM scoped s)
            AND ae.at >= w.from_at AND ae.at <= w.until_at
            AND ((ae.action = 'member.edit' AND ae.after ? 'phoneE164')
                 OR ae.action = 'member.approve_phone_change')) AS phone_applied,
        (SELECT coalesce(json_object_agg(x.status, x.n), '{}'::json)
           FROM (SELECT r.status, count(*)::int AS n FROM public.phone_change_request r
                  JOIN scoped s ON s.id = r.member_id
                  WHERE r.requested_at >= w.from_at AND r.requested_at <= w.until_at
                  GROUP BY r.status) x) AS phone_requests
        FROM w`),
  );
  const r = rows[0]!;
  const approvalsByStaff = r.approvals_by_staff;
  const requests = r.phone_requests;
  const count = (status: string) => requests[status] ?? 0;
  return {
    ok: true,
    report: {
      election: summary(row),
      from: new Date(r.from_at),
      until: new Date(r.until_at),
      frozen: row.nominationsClosedAt !== null,
      approvals: approvalsByStaff.reduce((n, s) => n + s.count, 0),
      approvalsByStaff,
      imports: r.imports,
      hbcTransfers:
        row.scopeType === "HBC"
          ? { into: r.transfers_into, outOf: r.transfers_out }
          : row.scopeType === "PARISH"
            ? { into: r.transfers_into, outOf: null }
            : null,
      departments:
        row.scopeType === "HBC"
          ? null
          : {
              declared: r.declared,
              ended: r.ended,
              confirmed: r.confirmed,
              confirmationsByCommitteeMember: r.confirmations_by,
            },
      phoneChanges: {
        applied: r.phone_applied,
        requested: Object.values(requests).reduce((n, c) => n + c, 0),
        approved: count("APPROVED"),
        rejected: count("REJECTED"),
        withdrawn: count("WITHDRAWN"),
        pending: count("PENDING"),
      },
    },
  };
}
