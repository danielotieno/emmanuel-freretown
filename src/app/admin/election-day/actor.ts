import "server-only";
import { headers } from "next/headers";
import { requireStaff } from "@/app/_lib/staff";
import type { ElectionActor } from "@/modules/elections";

/**
 * The signed-in Election Committee Member, as the elections module wants them. Election day is
 * theirs alone (D72); the module checks the role again (CLAUDE.md rule 1).
 */
export async function committeeMember() {
  const staff = await requireStaff("ELECTION_COMMITTEE_MEMBER");
  const actor: ElectionActor = {
    userId: staff.userId,
    grants: staff.grants,
    requestId: (await headers()).get("x-request-id") ?? undefined,
  };
  return { staff, actor };
}
