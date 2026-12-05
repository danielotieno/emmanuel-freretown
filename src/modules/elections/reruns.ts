import { and, asc, eq } from "drizzle-orm";
import { isUniqueViolation, safeQuery, type DbOrTx } from "../../db";
import { candidate, election, position } from "../../db/schema";
import * as audit from "../audit";
import {
  lockElection,
  Refused,
  run,
  staff,
  UUID,
  type ElectionActor,
  type ElectionResult,
} from "./admin";
import { checkTitle } from "./rules";

/**
 * Re-runs (#228, E3, D77, database-design.md §7.13). A tie for first place at an official
 * election is decided by a re-run: an election of its own for that one position, between only
 * the candidates who tied, in the same round and scope, using the original's frozen electorate.
 * The database enforces each of these whatever the caller does; its outcome is carried back to
 * the original's tied candidates by `settleByRerun` (admin.ts).
 */

/** The suggested title: the original's, then the position. At most 120 characters. */
export function rerunTitle(parentTitle: string, positionTitle: string): string {
  const suffix = `: ${positionTitle} re-run`;
  const room = 120 - [...suffix].length;
  const parent = [...parentTitle];
  const head =
    parent.length > room
      ? `${parent
          .slice(0, room - 1)
          .join("")
          .trimEnd()}…`
      : parentTitle;
  return `${head}${suffix}`;
}

/**
 * Creates the re-run for a tied position of an official election whose results are declared
 * (D77). In one transaction: the re-run as DRAFT with the original's round, scope and online
 * voting; its one position; its nominations opened; and each tied candidate entered as
 * ACCEPTED, with the tied candidacy's source, nominator and seconder. No one else can be
 * nominated in it. The committee then sets its voting window, from the next day on (EL016), and
 * for online voting its key. Election Committee Members and Super Administrators (§7.4).
 */
export async function createRerun(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; positionId: string; title?: string },
): Promise<ElectionResult<{ electionId: string }>> {
  try {
    return await run(db, actor, "administer", async (tx) => {
      if (!UUID.test(input.positionId)) throw new Refused("not_found");
      const parent = await lockElection(tx, input.electionId);
      const [tied] = await safeQuery(() =>
        tx
          .select({ title: position.title })
          .from(position)
          .where(and(eq(position.id, input.positionId), eq(position.electionId, parent.id))),
      );
      if (!tied) throw new Refused("not_found");
      if (parent.status !== "RESULTS_DECLARED" || parent.isPilot) {
        throw new Refused("wrong_status");
      }
      const candidates = await safeQuery(() =>
        tx
          .select()
          .from(candidate)
          .where(and(eq(candidate.positionId, input.positionId), eq(candidate.status, "TIED")))
          .orderBy(asc(candidate.createdAt), asc(candidate.id)),
      );
      if (candidates.length < 2) throw new Refused("wrong_status");
      const title = checkTitle(input.title ?? rerunTitle(parent.title, tied.title));
      if (!title) throw new Refused("invalid");

      const [row] = await safeQuery(() =>
        tx
          .insert(election)
          .values({
            roundId: parent.roundId,
            isPilot: false,
            title,
            scopeType: parent.scopeType,
            hbcId: parent.hbcId,
            departmentId: parent.departmentId,
            onlineVoting: parent.onlineVoting,
            kind: "RERUN",
            parentElectionId: parent.id,
            rerunPositionId: input.positionId,
            createdByUserId: actor.userId,
          })
          .returning({ id: election.id }),
      );
      const electionId = row!.id;
      const [pos] = await safeQuery(() =>
        tx
          .insert(position)
          .values({ electionId, title: tied.title, sortOrder: 1 })
          .returning({ id: position.id }),
      );
      await audit.write(tx, {
        actor: staff(actor),
        action: "election.create",
        entityType: "election",
        entityId: electionId,
        after: {
          title,
          roundId: parent.roundId,
          isPilot: false,
          scope: parent.scopeType,
          unitId: parent.hbcId ?? parent.departmentId ?? null,
          positions: [tied.title],
          kind: "RERUN",
          parentElectionId: parent.id,
          rerunPositionId: input.positionId,
        },
        requestId: actor.requestId,
      });

      await safeQuery(() =>
        tx
          .update(election)
          .set({ status: "NOMINATIONS_OPEN", updatedAt: new Date(), version: 1 })
          .where(eq(election.id, electionId)),
      );
      await audit.write(tx, {
        actor: staff(actor),
        action: "election.open_nominations",
        entityType: "election",
        entityId: electionId,
        before: { status: "DRAFT" },
        after: { status: "NOMINATIONS_OPEN" },
        requestId: actor.requestId,
      });

      for (const c of candidates) {
        const [entered] = await safeQuery(() =>
          tx
            .insert(candidate)
            .values({
              positionId: pos!.id,
              electionId,
              memberId: c.memberId,
              source: c.source,
              nominatedByMemberId: c.nominatedByMemberId,
              secondedByMemberId: c.secondedByMemberId,
              status: "ACCEPTED",
              enteredByUserId: actor.userId,
            })
            .returning({ id: candidate.id }),
        );
        await audit.write(tx, {
          actor: staff(actor),
          action: "candidate.nominate",
          entityType: "candidate",
          entityId: entered!.id,
          after: {
            electionId,
            positionId: pos!.id,
            memberId: c.memberId,
            source: c.source,
            nominatedByMemberId: c.nominatedByMemberId,
            secondedByMemberId: c.secondedByMemberId,
            status: "ACCEPTED",
            rerunOfCandidateId: c.id,
          },
          requestId: actor.requestId,
        });
      }
      return { electionId };
    });
  } catch (error) {
    // election_rerun_position_uq: this tie already has its re-run.
    if (isUniqueViolation(error, "election_rerun_position_uq")) {
      return { ok: false, reason: "rerun_exists" };
    }
    throw error;
  }
}
