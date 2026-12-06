import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { safeQuery, type Transaction } from "../../db";
import { departmentMembership } from "../../db/schema";
import * as audit from "../audit";

/**
 * Confirms department periods in place on a department election's signed list (#171, D62,
 * database-design.md §4, §7.11), inside the caller's transaction: the elections module calls it
 * from `recordListCheck`, after the list check is inserted, and checks who may (rule 1). Each
 * period still open and DECLARED becomes CONFIRMED by the database clock, naming the list check
 * it was signed on (`confirmed_in_election_id`), and its member's trail gets
 * `member.confirm_department` (rule 4): the department and the election, never the signer.
 * `department_membership_guard` refuses any period that isn't the department's, declared before
 * nominations opened, on a list recorded in this transaction.
 *
 * Returns how many were confirmed: fewer than asked when a period changed since the caller read
 * it (ended, or confirmed). The caller then refuses, which undoes the transaction.
 */
export async function confirmDepartmentPeriods(
  tx: Transaction,
  input: {
    actor: audit.StaffActor;
    departmentId: string;
    electionId: string;
    periodIds: readonly string[];
    requestId?: string;
  },
): Promise<number> {
  if (input.periodIds.length === 0) return 0;
  const confirmed = await safeQuery(() =>
    tx
      .update(departmentMembership)
      .set({
        state: "CONFIRMED",
        confirmedByUserId: input.actor.userId,
        confirmedAt: sql`now()`,
        confirmedInElectionId: input.electionId,
      })
      .where(
        and(
          inArray(departmentMembership.id, [...input.periodIds]),
          eq(departmentMembership.departmentId, input.departmentId),
          eq(departmentMembership.state, "DECLARED"),
          isNull(departmentMembership.validTo),
        ),
      )
      .returning({ memberId: departmentMembership.memberId }),
  );
  for (const { memberId } of confirmed) {
    await audit.write(tx, {
      actor: input.actor,
      action: "member.confirm_department",
      entityType: "member",
      entityId: memberId,
      before: { state: "DECLARED" },
      after: { state: "CONFIRMED", departmentId: input.departmentId, electionId: input.electionId },
      requestId: input.requestId,
    });
  }
  return confirmed.length;
}
