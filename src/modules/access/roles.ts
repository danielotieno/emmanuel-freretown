/**
 * Staff roles and scopes (requirements §3, FR-10). Pure rules, no database.
 */

export const STAFF_ROLES = [
  "SUPER_ADMIN",
  "MEMBERSHIP_ADMIN",
  "REGISTRATION_OFFICER",
  "ELECTION_COMMITTEE_MEMBER",
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/**
 * Roles granted with nothing but the role itself. Election Committee Member also names the
 * person's member record, or records that they have none (D62), so it is granted only through
 * `grantElectionCommitteeMember`; its screens come with the elections staff portal.
 */
export const PLAIN_ROLES = ["SUPER_ADMIN", "MEMBERSHIP_ADMIN", "REGISTRATION_OFFICER"] as const;
export type PlainRole = (typeof PLAIN_ROLES)[number];

/** Where a role applies. Release 1 grants are all GLOBAL; HBC and department scopes are for Release 2 coordinators. */
export type Scope = { type: "GLOBAL" } | { type: "HBC" | "DEPARTMENT"; id: string };

export const GLOBAL: Scope = { type: "GLOBAL" };

/** An active role assignment. */
export interface RoleGrant {
  role: StaffRole;
  scope: Scope;
}

/**
 * The roles that satisfy a requirement for `role`. A Super Administrator can do "everything an
 * administrator can do" (requirements §3), so it satisfies Membership Administrator. Nothing
 * else is implied: a Registration Officer's work needs the Registration Officer role, which the
 * Church Secretary and Wardens are granted alongside Membership Administrator, and an Election
 * Committee Member's work needs that role.
 */
const SATISFIED_BY: Record<StaffRole, readonly StaffRole[]> = {
  SUPER_ADMIN: ["SUPER_ADMIN"],
  MEMBERSHIP_ADMIN: ["MEMBERSHIP_ADMIN", "SUPER_ADMIN"],
  REGISTRATION_OFFICER: ["REGISTRATION_OFFICER"],
  // Not satisfied by Super Administrator: ADR 0004 §5 keeps the technical lead out of the key
  // and ballot work. Election administration that a Super Administrator may also do asks for
  // either role (database-design.md §7.4).
  ELECTION_COMMITTEE_MEMBER: ["ELECTION_COMMITTEE_MEMBER"],
};

function covers(granted: Scope, required: Scope): boolean {
  if (granted.type === "GLOBAL") return true;
  return required.type === granted.type && required.id === granted.id;
}

/**
 * What a page or action needs: one role, any one of several (work two roles share, such as
 * corrections, FR-5: Registration Officer or Membership Administrator), or null for any active
 * grant (pages every staff member may see, such as the staff home page).
 */
export type RoleRequirement = StaffRole | readonly [StaffRole, ...StaffRole[]] | null;

/** Whether `grants` allow work that needs `role` (see `RoleRequirement`) in `scope`. */
export function isAllowed(
  grants: readonly RoleGrant[],
  role: RoleRequirement,
  scope: Scope = GLOBAL,
): boolean {
  const any: readonly StaffRole[] | null =
    role === null || typeof role !== "string" ? role : [role];
  return grants.some(
    (g) =>
      (any === null || any.some((r) => SATISFIED_BY[r].includes(g.role))) && covers(g.scope, scope),
  );
}

const MINUTE = 60_000;

/**
 * Idle timeout (D32, Q22): 30 minutes for anyone holding Membership Administrator or Super
 * Administrator, even alongside Registration Officer; 4 hours for Registration Officers alone.
 * A staff user with no active role gets the shorter one.
 */
export function idleTimeoutMs(grants: readonly RoleGrant[]): number {
  const officerOnly = grants.length > 0 && grants.every((g) => g.role === "REGISTRATION_OFFICER");
  return officerOnly ? 240 * MINUTE : 30 * MINUTE;
}
