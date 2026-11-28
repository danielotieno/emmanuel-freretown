import { sql } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";

/**
 * The staff dashboard's figures about members: counts only, never a name, a phone number or an
 * FWO number. Callers check the administrator's role first (CLAUDE.md rule 1).
 */
export interface MembershipOverview {
  active: number;
  /** Members marked inactive: still in the registry, and able to become active again. */
  inactive: number;
  /** Active members whose record was created in the last seven days. */
  joinedThisWeek: number;
  /** Active members with no personal phone (BR-06): they can't receive an SMS. */
  withoutPhone: number;
  /** Active members in no active department, so in no row of `byDepartment`. */
  withoutDepartment: number;
  /**
   * Active members in each active HBC, the largest first; an HBC with none is included. A member
   * whose HBC has been deactivated is in `active` but in no row here.
   */
  byHbc: UnitCount[];
  /**
   * Active members in each active department, the largest first, declared or confirmed (BR-05).
   * A member may be in several departments or in none, so these don't add up to `active`.
   */
  byDepartment: UnitCount[];
}

export interface UnitCount {
  id: string;
  name: string;
  active: number;
}

export async function membershipOverview(db: DbOrTx): Promise<MembershipOverview> {
  const [counts, byHbc, byDepartment] = await Promise.all([
    safeQuery(() =>
      db.execute<{
        active: number;
        inactive: number;
        joined: number;
        without_phone: number;
        without_department: number;
      }>(sql`
        SELECT count(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
               count(*) FILTER (WHERE status = 'INACTIVE')::int AS inactive,
               count(*) FILTER (WHERE status = 'ACTIVE'
                                  AND created_at >= now() - interval '7 days')::int AS joined,
               count(*) FILTER (WHERE status = 'ACTIVE' AND phone_e164 IS NULL)::int AS without_phone,
               count(*) FILTER (WHERE status = 'ACTIVE' AND NOT EXISTS (
                 SELECT 1 FROM department_membership dm
                   JOIN department d ON d.id = dm.department_id AND d.is_active
                  WHERE dm.member_id = member.id AND dm.valid_to IS NULL))::int AS without_department
          FROM member`),
    ),
    safeQuery(() =>
      db.execute<{ id: string; name: string; active: number }>(sql`
        SELECT h.id, h.name, count(m.id)::int AS active
          FROM hbc h
          LEFT JOIN member_hbc_assignment a ON a.hbc_id = h.id AND a.valid_to IS NULL
          LEFT JOIN member m ON m.id = a.member_id AND m.status = 'ACTIVE'
         WHERE h.is_active
         GROUP BY h.id, h.name, h.sort_order
         ORDER BY count(m.id) DESC, h.sort_order, h.name`),
    ),
    safeQuery(() =>
      db.execute<{ id: string; name: string; active: number }>(sql`
        SELECT d.id, d.name, count(m.id)::int AS active
          FROM department d
          LEFT JOIN department_membership dm ON dm.department_id = d.id AND dm.valid_to IS NULL
          LEFT JOIN member m ON m.id = dm.member_id AND m.status = 'ACTIVE'
         WHERE d.is_active
         GROUP BY d.id, d.name, d.sort_order
         ORDER BY count(m.id) DESC, d.sort_order, d.name`),
    ),
  ]);
  const c = counts.rows[0];
  const rows = (result: { rows: UnitCount[] }) =>
    result.rows.map((row) => ({ id: row.id, name: row.name, active: row.active }));
  return {
    active: c?.active ?? 0,
    inactive: c?.inactive ?? 0,
    joinedThisWeek: c?.joined ?? 0,
    withoutPhone: c?.without_phone ?? 0,
    withoutDepartment: c?.without_department ?? 0,
    byHbc: rows(byHbc),
    byDepartment: rows(byDepartment),
  };
}

/**
 * Active members in every HBC and department, active or not, by the unit's id: for the page that
 * lists the units (FR-9). Counts only.
 */
export async function unitMemberCounts(
  db: DbOrTx,
): Promise<{ hbcs: Map<string, number>; departments: Map<string, number> }> {
  const result = await safeQuery(() =>
    db.execute<{ kind: "hbc" | "department"; id: string; active: number }>(sql`
      SELECT 'hbc' AS kind, a.hbc_id AS id, count(*)::int AS active
        FROM member_hbc_assignment a
        JOIN member m ON m.id = a.member_id AND m.status = 'ACTIVE'
       WHERE a.valid_to IS NULL
       GROUP BY a.hbc_id
      UNION ALL
      SELECT 'department', dm.department_id, count(*)::int
        FROM department_membership dm
        JOIN member m ON m.id = dm.member_id AND m.status = 'ACTIVE'
       WHERE dm.valid_to IS NULL
       GROUP BY dm.department_id`),
  );
  const hbcs = new Map<string, number>();
  const departments = new Map<string, number>();
  for (const row of result.rows) (row.kind === "hbc" ? hbcs : departments).set(row.id, row.active);
  return { hbcs, departments };
}
