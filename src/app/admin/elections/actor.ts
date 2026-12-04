import "server-only";
import { headers } from "next/headers";
import { requireStaff } from "@/app/_lib/staff";
import type { ElectionActor } from "@/modules/elections";

/**
 * The signed-in Election Committee Member or Super Administrator, as the elections module wants
 * them (database-design.md §7.4). The module checks the role again for each piece of work, and
 * keeps the key and the ballots from a Super Administrator (CLAUDE.md rule 1, ADR 0004 §5).
 */
export async function electionsStaff() {
  const staff = await requireStaff(["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"]);
  const actor: ElectionActor = {
    userId: staff.userId,
    grants: staff.grants,
    requestId: (await headers()).get("x-request-id") ?? undefined,
  };
  return { staff, actor };
}
