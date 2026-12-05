import { and, eq, sql } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import { election, voterParticipation } from "../../db/schema";
import { refusalFor, UUID, type ElectionActor, type ElectionResult } from "./admin";
import type { BallotExport } from "./ballot-export";
import { mayDo } from "./rules";
import { isContested, readTallies } from "./tallies";

/**
 * Reading ballots (ADR 0004 §2, §3). The application has no privilege on `ballot` or
 * `ballot_cast`: it counts and exports shuffled ballots only through the owner functions, which
 * refuse until the election's ballots are shuffled and audit each export. Election Committee
 * Members only (database-design.md §7.4).
 */

/** How many shuffled ballots an election has, for the check against online participation (D57). */
export async function countBallots(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ count: number }>> {
  if (!mayDo(actor.grants, "keysAndBallots")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  try {
    // In its own (sub)transaction, so a refusal doesn't abort the caller's.
    return await db.transaction(async (tx) => {
      const { rows } = await safeQuery(() =>
        tx.execute<{ n: number }>(sql`SELECT public.count_ballots(${electionId}::uuid) AS n`),
      );
      return { ok: true as const, count: rows[0]!.n };
    });
  } catch (error) {
    const reason = refusalFor(error);
    if (reason) return { ok: false, reason };
    throw error;
  }
}

/**
 * The ballot export for the offline tally (ADR 0004 §3, `ballot-export.ts`): the election's
 * public key, the ballot's positions (the contested ones, in order) with their standing
 * candidates, online participation, and the shuffled ciphertexts in stored order. The function
 * audits the export (`election.export_ballots`). At a pilot it is sealed until the paper result
 * is declared (D38), here and in `export_ballots`.
 */
export async function exportBallots(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ export: BallotExport }>> {
  if (!mayDo(actor.grants, "keysAndBallots")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  try {
    return await db.transaction(async (tx) => {
      const [row] = await safeQuery(() =>
        tx
          .select({
            title: election.title,
            status: election.status,
            isPilot: election.isPilot,
            onlineVoting: election.onlineVoting,
          })
          .from(election)
          .where(eq(election.id, electionId)),
      );
      if (!row || !row.onlineVoting) return { ok: false as const, reason: "not_found" as const };
      if (row.isPilot && row.status !== "RESULTS_DECLARED") {
        return { ok: false as const, reason: "sealed" as const };
      }
      const { rows } = await safeQuery(() =>
        tx.execute<{ public_key: Buffer; ciphertext: Buffer }>(
          sql`SELECT * FROM public.export_ballots(${electionId}::uuid, ${actor.userId}, ${actor.requestId ?? null})`,
        ),
      );
      // One after another, on the transaction's one connection.
      const { rows: keyRows } = await safeQuery(() =>
        tx.execute<{ public_key: Buffer }>(
          sql`SELECT public_key FROM public.election WHERE id = ${electionId}::uuid`,
        ),
      );
      const positions = await readTallies(tx, electionId);
      const [participation] = await safeQuery(() =>
        tx
          .select({ n: sql<number>`count(*)::int` })
          .from(voterParticipation)
          .where(
            and(
              eq(voterParticipation.electionId, electionId),
              eq(voterParticipation.channel, "ONLINE"),
            ),
          ),
      );
      const key = rows[0]?.public_key ?? keyRows[0]?.public_key;
      return {
        ok: true as const,
        export: {
          electionId,
          title: row.title,
          publicKey: new Uint8Array(key!),
          positions: positions.filter(isContested).map((p) => ({
            id: p.positionId,
            title: p.title,
            candidates: p.candidates.map((c) => ({
              id: c.candidateId,
              name: c.name ?? "Name removed",
            })),
          })),
          onlineParticipation: participation?.n ?? 0,
          ballots: rows.map((r) => new Uint8Array(r.ciphertext)),
        },
      };
    });
  } catch (error) {
    const reason = refusalFor(error);
    if (reason) return { ok: false, reason };
    throw error;
  }
}
