import { eq, sql } from "drizzle-orm";
import { safeQuery, type DbOrTx } from "../../db";
import { candidate, election, officeHolder } from "../../db/schema";
import { findVoter, sittingValid, type VoterSitting } from "./online-vote";
import { memberSeesCounts } from "./rules";
import { isContested, readTallies, resultsOf } from "./tallies";

/**
 * Official results on /vote (D57, D80, #228, database-design.md §7.14). After a phone code, a
 * member sees the declared result of each official election they could vote in: while its
 * electorate is kept, if they are in it; once D51 removes it, if they are now a member of its HBC,
 * its department (confirmed) or the parish. Never a pilot's (D38, D52). Per-candidate counts only
 * during the 5-day complaint window (D53); then who was elected and the totals.
 *
 * No authorisation by role: the phone code and the FWO number are the member's proof, as for
 * voting. Every non-match is the same empty answer (rule 3). Nothing here is logged or audited:
 * reading a result changes nothing (rule 4), and logs carry counts only (rule 2).
 */

/** At most this many results, the latest first. */
const MAX_RESULTS = 20;

/** How a position ended, as members read it, with names only of those elected or tied. */
export type MemberOutcome =
  /** No one stood. */
  | { kind: "vacant" }
  /** One candidate, elected without a vote (E3). */
  | { kind: "unopposed"; name: string | null }
  /** The most votes. */
  | { kind: "elected"; name: string | null }
  /** Tied for first place: a re-run between them decides (D77). */
  | { kind: "tied"; names: (string | null)[] }
  /** Tied, then decided by the re-run. */
  | { kind: "elected_at_rerun"; name: string | null }
  /** Tied, and no one was elected at the re-run: the position stays vacant. */
  | { kind: "vacant_after_rerun" };

export interface MemberPositionResult {
  title: string;
  outcome: MemberOutcome;
  /**
   * Each standing candidate's votes, most first: only while counts are shown, and only for a
   * contested position. Null otherwise.
   */
  candidates: { name: string | null; votes: number }[] | null;
  /** A contested position's totals (D72: they name no one); null for one not voted on (E3). */
  totals: { abstentions: number; spoilt: number; ballots: number } | null;
}

export interface MemberElectionResult {
  id: string;
  title: string;
  /** A re-run deciding a tie in another election (D77). */
  isRerun: boolean;
  resultsDeclaredAt: Date;
  /** Per-candidate counts are shown: the complaint window hasn't ended (D53, D57). */
  countsShown: boolean;
  positions: MemberPositionResult[];
}

export type VoterResultsResult =
  | {
      ok: true;
      /** Null, with no results, for every non-match (rule 3). */
      voterName: string | null;
      results: MemberElectionResult[];
    }
  /** The sitting is over or was never valid: the member asks for a new code. */
  | { ok: false; reason: "sitting" };

type VisibleElection = {
  id: string;
  title: string;
  kind: "REGULAR" | "RERUN";
  online_voting: boolean;
  declared_ms: number;
  final_ms: number | null;
  settled: boolean;
  removed: boolean;
  now_ms: number;
};

/**
 * The declared official elections whose results the sitting's member may see (D57, D80), the
 * latest first. A sitting that isn't valid is refused; every other non-match, including a member
 * with no results to see, is the same empty answer (rule 3).
 */
export async function findVoterResults(
  db: DbOrTx,
  sitting: VoterSitting,
  otpSecret: string,
): Promise<VoterResultsResult> {
  return db.transaction(async (tx): Promise<VoterResultsResult> => {
    if (!(await sittingValid(tx, sitting, otpSecret))) return { ok: false, reason: "sitting" };
    const voter = await findVoter(tx, sitting);
    if (!voter) return { ok: true, voterName: null, results: [] };

    // Times as epoch milliseconds: a raw query returns timestamps as text. The family's final
    // result and the clock are the database's, as the removal reads them (§7.10, §7.13).
    const { rows } = await safeQuery(() =>
      tx.execute<VisibleElection>(sql`
        SELECT e.id, e.title, e.kind, e.online_voting,
               (extract(epoch FROM e.results_declared_at) * 1000)::float8 AS declared_ms,
               (extract(epoch FROM f.final_at) * 1000)::float8 AS final_ms,
               coalesce(f.settled, false) AS settled,
               e.records_removed_at IS NOT NULL AS removed,
               (extract(epoch FROM now()) * 1000)::float8 AS now_ms
          FROM public.election e
         CROSS JOIN LATERAL public.election_final_result(e.id) f
         WHERE e.status = 'RESULTS_DECLARED' AND NOT e.is_pilot
           AND (
             -- While the electorate is kept: the members in it (D51, D54, D71).
             EXISTS (SELECT 1 FROM public.electorate_entry ee
                      WHERE ee.election_id = e.id AND ee.member_id = ${voter.memberId}::uuid)
             -- Once D51 removed it: the current members of its HBC, department or the parish.
             OR (e.records_removed_at IS NOT NULL AND (
                   e.scope_type = 'PARISH'
                   OR (e.scope_type = 'HBC' AND EXISTS (
                         SELECT 1 FROM public.member_hbc_assignment a
                          WHERE a.member_id = ${voter.memberId}::uuid
                            AND a.hbc_id = e.hbc_id AND a.valid_to IS NULL))
                   OR (e.scope_type = 'DEPARTMENT' AND EXISTS (
                         SELECT 1 FROM public.department_membership d
                          WHERE d.member_id = ${voter.memberId}::uuid
                            AND d.department_id = e.department_id
                            AND d.state = 'CONFIRMED' AND d.valid_to IS NULL)))))
         ORDER BY e.results_declared_at DESC, e.title
         LIMIT ${MAX_RESULTS}`),
    );
    if (rows.length === 0) return { ok: true, voterName: null, results: [] };

    const results: MemberElectionResult[] = [];
    // One after another: a transaction's one connection runs one query at a time.
    for (const row of rows) {
      const countsShown = memberSeesCounts(
        {
          finalResultAt:
            row.settled && row.final_ms !== null ? new Date(Number(row.final_ms)) : null,
          recordsRemoved: row.removed,
        },
        new Date(Number(row.now_ms)),
      );
      results.push({
        id: row.id,
        title: row.title,
        isRerun: row.kind === "RERUN",
        resultsDeclaredAt: new Date(Number(row.declared_ms)),
        countsShown,
        positions: await positionsOf(tx, row.id, row.online_voting, countsShown),
      });
    }
    return { ok: true, voterName: voter.fullName, results };
  });
}

/** Each position's result for members: outcome from the candidates' statuses, counts if shown. */
async function positionsOf(
  tx: DbOrTx,
  electionId: string,
  onlineVoting: boolean,
  countsShown: boolean,
): Promise<MemberPositionResult[]> {
  const tallies = await readTallies(tx, electionId);
  // Official elections only: paper and online added together, as declared (§7.9).
  const computed = resultsOf(tallies, onlineVoting);
  const candidates = await safeQuery(() =>
    tx
      .select({ id: candidate.id, status: candidate.status, memberId: candidate.memberId })
      .from(candidate)
      .where(eq(candidate.electionId, electionId)),
  );
  const statuses = new Map(candidates.map((c) => [c.id, c.status]));
  // A name D45 removed from the member record is kept by the record of office-holders (D52,
  // D77). A member holds one office per round, recorded on the original election even when a
  // re-run elected them, so the round and the member find it from a re-run too.
  const kept = new Map(
    (
      await safeQuery(() =>
        tx
          .select({ memberId: officeHolder.memberId, name: officeHolder.memberName })
          .from(officeHolder)
          .innerJoin(election, eq(election.roundId, officeHolder.roundId))
          .where(eq(election.id, electionId)),
      )
    ).map((o) => [o.memberId, o.name]),
  );
  const memberOf = new Map(candidates.map((c) => [c.id, c.memberId]));
  // The positions a re-run decided, or is deciding (D77).
  const reruns = new Set(
    (
      await safeQuery(() =>
        tx
          .select({ positionId: election.rerunPositionId })
          .from(election)
          .where(eq(election.parentElectionId, electionId)),
      )
    ).map((r) => r.positionId),
  );

  return tallies.map((p, i) => {
    const result = computed[i]!;
    const contested = isContested(p);
    const nameOf = (c: { candidateId: string; name: string | null }) =>
      c.name ??
      (statuses.get(c.candidateId) === "ELECTED"
        ? (kept.get(memberOf.get(c.candidateId) ?? "") ?? null)
        : null);
    const elected = p.candidates.find((c) => statuses.get(c.candidateId) === "ELECTED");
    const tied = p.candidates.filter((c) => statuses.get(c.candidateId) === "TIED");
    const byRerun = reruns.has(p.positionId);

    let outcome: MemberOutcome;
    if (tied.length > 0) outcome = { kind: "tied", names: tied.map(nameOf) };
    else if (elected && byRerun) outcome = { kind: "elected_at_rerun", name: nameOf(elected) };
    else if (elected && contested) outcome = { kind: "elected", name: nameOf(elected) };
    else if (elected) outcome = { kind: "unopposed", name: nameOf(elected) };
    else outcome = byRerun ? { kind: "vacant_after_rerun" } : { kind: "vacant" };

    return {
      title: p.title,
      outcome,
      candidates:
        countsShown && contested
          ? result.candidates
              .map((c) => ({ name: nameOf(c), votes: c.total ?? 0 }))
              .sort((a, b) => b.votes - a.votes)
          : null,
      totals:
        contested && result.ballots !== null
          ? {
              abstentions: result.abstentions ?? 0,
              spoilt: result.spoilt ?? 0,
              ballots: result.ballots,
            }
          : null,
    };
  });
}

/**
 * Whether any official election has a declared result (D57): /vote then offers the way in to see
 * results. A yes or no only, safe to show every visitor: no titles, names or counts.
 */
export async function anyOfficialResults(db: DbOrTx): Promise<boolean> {
  const { rows } = await safeQuery(() =>
    db.execute<{ any: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM public.election
                      WHERE status = 'RESULTS_DECLARED' AND NOT is_pilot) AS any`),
  );
  return Boolean(rows[0]?.any);
}
