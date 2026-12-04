import { sql } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import { refusalFor, type ElectionActor, type ElectionResult } from "./admin";
import { mayDo } from "./rules";

/**
 * Reading ballots (ADR 0004 §2, §3). The application has no privilege on `ballot` or
 * `ballot_cast`: it counts and exports shuffled ballots only through the owner functions, which
 * refuse until the election's ballots are shuffled and audit each export. Election Committee
 * Members only (database-design.md §7.4).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
 * The election's public key and its shuffled ciphertexts, in stored order, for the offline
 * tally (ADR 0004 §3). The function audits the export (`election.export_ballots`).
 */
export async function exportBallots(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ publicKey: Uint8Array; ciphertexts: Uint8Array[] }>> {
  if (!mayDo(actor.grants, "keysAndBallots")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  try {
    return await db.transaction(async (tx) => {
      const [{ rows: keyRows }, { rows }] = [
        await safeQuery(() =>
          tx.execute<{ public_key: Buffer }>(
            sql`SELECT public_key FROM public.election WHERE id = ${electionId}::uuid`,
          ),
        ),
        await safeQuery(() =>
          tx.execute<{ public_key: Buffer; ciphertext: Buffer }>(
            sql`SELECT * FROM public.export_ballots(${electionId}::uuid, ${actor.userId}, ${actor.requestId ?? null})`,
          ),
        ),
      ];
      const key = rows[0]?.public_key ?? keyRows[0]?.public_key;
      return {
        ok: true as const,
        publicKey: new Uint8Array(key!),
        ciphertexts: rows.map((r) => new Uint8Array(r.ciphertext)),
      };
    });
  } catch (error) {
    const reason = refusalFor(error);
    if (reason) return { ok: false, reason };
    throw error;
  }
}
