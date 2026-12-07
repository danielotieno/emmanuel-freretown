import { and, asc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { safeQuery, SafeDatabaseError, type DbOrTx, type Transaction } from "../../db";
import {
  candidate,
  election,
  electionListCheck,
  electionRound,
  electionTurnout,
  electorateEntry,
  hbc,
  member,
  memberHbcAssignment,
  position,
} from "../../db/schema";
import type { RoleGrant } from "../access";
import * as audit from "../audit";
import { readFwoNumber } from "../membership";
import {
  checkTitle,
  detailsEditable,
  formatFingerprint,
  isP256PublicKey,
  mayDo,
  POSITION_TEMPLATES,
  readFingerprint,
  TRANSITIONS,
  type ElectionScope,
  type ElectionStatus,
  type ElectionWork,
  type TransitionTarget,
} from "./rules";
import { readTallies, resultsOf } from "./tallies";

/**
 * Election administration (#32, domain-model.md §4, database-design.md §7): rounds, elections
 * and their positions, nominations, the lifecycle, and the election's public key (ADR 0004 §1).
 *
 * Each function checks who may do it itself (CLAUDE.md rule 1, database-design.md §7.4) and
 * writes its audit entry in the same transaction (rule 4). The database's triggers enforce the
 * lifecycle and the candidacy rules whatever the caller does (§7.2); their refusals come back
 * here as reasons.
 */

/** Who is acting: a staff user, with the grants `requireStaff` found. */
export interface ElectionActor {
  userId: string;
  grants: readonly RoleGrant[];
  requestId?: string;
}

export type ElectionRefusal =
  /** The actor's roles don't allow it (§7.4). */
  | "forbidden"
  | "not_found"
  /** A title, time or key that isn't valid. */
  | "invalid"
  /** Not allowed in the election's current status (EL001). */
  | "wrong_status"
  /** Someone changed the election since it was read. */
  | "stale"
  /** An election committee member can't be a candidate, nor a candidate join the committee (D62, EL002). */
  | "committee_member"
  /** Already elected in this round (D56, EL003). */
  | "already_elected"
  /** Already nominated for this position. */
  | "already_nominated"
  /** Nominations can't close while a nomination is neither accepted nor withdrawn (EL004). */
  | "nominations_pending"
  /** Nominations can't close while an accepted candidate isn't in the electorate (invariant 6, EL007). */
  | "candidate_not_eligible"
  /** Nominations can't close in an HBC or department election before its list check (D58, EL012). */
  | "list_check_pending"
  /** The fingerprint typed doesn't match the key entered. */
  | "fingerprint_mismatch"
  /** Voting needs its window, and online voting a confirmed key. */
  | "not_ready"
  /** The election can't be tallied until every contested position's totals are confirmed (EL010). */
  | "totals_pending"
  /** At a pilot, online ballots and totals are sealed until the paper result is declared (D38). */
  | "sealed"
  /** Already recorded, such as the key's destruction. */
  | "already_recorded"
  /** The member's record is no longer ACTIVE or INACTIVE (D71, EL008). */
  | "cannot_vote"
  /** The member voted online in this election, so gets no paper ballot (official elections). */
  | "already_voted_online"
  /** The member is already checked in for this election. */
  | "already_checked_in"
  /** An unopposed position has no tally (E3). */
  | "unopposed"
  /** The totals don't name exactly the position's accepted candidates. */
  | "incomplete"
  /** No paper totals are entered for the position yet. */
  | "nothing_entered"
  /** The paper totals are confirmed, so final. */
  | "confirmed"
  /** Whoever entered the paper totals can't confirm them (D72). */
  | "same_officer"
  /** A re-run's voting can't open on the day it was created (ADR 0004 §1, D77, EL016). */
  | "rerun_same_day"
  /** This tied position already has its re-run: one re-run per tie (D77). */
  | "rerun_exists";

/** D56: the member already stands elsewhere in the round, and where. */
export interface AlreadyStanding {
  ok: false;
  reason: "already_standing";
  election: string;
  position: string;
}

export type ElectionResult<T extends object = object> =
  ({ ok: true } & T) | { ok: false; reason: ElectionRefusal };

export class Refused extends Error {
  constructor(readonly reason: ElectionRefusal) {
    super(reason);
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The refusal a trigger's SQLSTATE stands for (database-design.md §7.2), if it is one. */
export function refusalFor(error: unknown): ElectionRefusal | null {
  if (!(error instanceof SafeDatabaseError)) return null;
  switch (error.sqlState) {
    case "EL001":
      return "wrong_status";
    case "EL002":
      return "committee_member";
    case "EL003":
      return "already_elected";
    case "EL004":
      return "nominations_pending";
    case "EL007":
      return "candidate_not_eligible";
    case "EL012":
      return "list_check_pending";
    case "EL008":
      return "cannot_vote";
    case "EL010":
      return "totals_pending";
    case "EL016":
      return "rerun_same_day";
    case "EL005":
    case "EL006":
      return "wrong_status";
    case "23503": // a foreign key: no such round, unit, position or member
      return "not_found";
    case "23514": // a CHECK, such as the voting window or a key that must be confirmed first
      return "not_ready";
    default:
      return null;
  }
}

export async function run<T extends object>(
  db: DbOrTx,
  actor: ElectionActor,
  work: ElectionWork,
  fn: (tx: Transaction) => Promise<T>,
): Promise<ElectionResult<T>> {
  if (!mayDo(actor.grants, work)) return { ok: false, reason: "forbidden" };
  try {
    const value = await db.transaction(fn);
    return { ok: true, ...value };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    const reason = refusalFor(error);
    if (reason) return { ok: false, reason };
    throw error;
  }
}

export function staff(actor: ElectionActor): audit.StaffActor {
  return { type: "STAFF", userId: actor.userId };
}

/** Locks an election at the version the actor saw, or refuses. */
export async function lockElection(tx: Transaction, electionId: string, version?: number) {
  if (!UUID.test(electionId)) throw new Refused("not_found");
  const [row] = await safeQuery(() =>
    tx.select().from(election).where(eq(election.id, electionId)).for("no key update"),
  );
  if (!row) throw new Refused("not_found");
  if (version !== undefined && row.version !== version) throw new Refused("stale");
  return row;
}

// ---------------------------------------------------------------- rounds and elections

/** D56: a round groups the HBC, department and PCC elections of one cycle. */
export async function createRound(
  db: DbOrTx,
  actor: ElectionActor,
  input: { title: string },
): Promise<ElectionResult<{ roundId: string }>> {
  return run(db, actor, "administer", async (tx) => {
    const title = checkTitle(input.title);
    if (!title) throw new Refused("invalid");
    const [row] = await safeQuery(() =>
      tx
        .insert(electionRound)
        .values({ title, createdByUserId: actor.userId })
        .returning({ id: electionRound.id }),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: "election_round.create",
      entityType: "election_round",
      entityId: row!.id,
      after: { title },
      requestId: actor.requestId,
    });
    return { roundId: row!.id };
  });
}

/**
 * Creates an election as DRAFT, with the positions of its scope's template (D55). A pilot has
 * no round (D56); every other election belongs to one.
 */
export async function createElection(
  db: DbOrTx,
  actor: ElectionActor,
  input: { roundId: string | null; title: string; scope: ElectionScope },
): Promise<ElectionResult<{ electionId: string }>> {
  return run(db, actor, "administer", async (tx) => {
    const title = checkTitle(input.title);
    const ids = [
      input.roundId,
      input.scope.type === "HBC" ? input.scope.hbcId : null,
      input.scope.type === "DEPARTMENT" ? input.scope.departmentId : null,
    ];
    if (!title) throw new Refused("invalid");
    if (ids.some((id) => id !== null && !UUID.test(id))) throw new Refused("not_found");
    const [row] = await safeQuery(() =>
      tx
        .insert(election)
        .values({
          roundId: input.roundId,
          isPilot: input.roundId === null,
          title,
          scopeType: input.scope.type,
          hbcId: input.scope.type === "HBC" ? input.scope.hbcId : null,
          departmentId: input.scope.type === "DEPARTMENT" ? input.scope.departmentId : null,
          createdByUserId: actor.userId,
        })
        .returning({ id: election.id }),
    );
    const electionId = row!.id;
    const titles = POSITION_TEMPLATES[input.scope.type];
    await safeQuery(() =>
      tx
        .insert(position)
        .values(titles.map((t, i) => ({ electionId, title: t, sortOrder: i + 1 }))),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.create",
      entityType: "election",
      entityId: electionId,
      after: {
        title,
        roundId: input.roundId,
        isPilot: input.roundId === null,
        scope: input.scope.type,
        unitId: ids[1] ?? ids[2] ?? null,
        positions: [...titles],
      },
      requestId: actor.requestId,
    });
    return { electionId };
  });
}

/** What may change up to NOMINATIONS_CLOSED. Omitted fields stay as they are. */
export interface ElectionDetails {
  title?: string;
  onlineVoting?: boolean;
  votingOpensAt?: Date | null;
  votingClosesAt?: Date | null;
}

/** Edits an election's title, voting window or online voting, up to NOMINATIONS_CLOSED. */
export async function updateElection(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; version: number; details: ElectionDetails },
): Promise<ElectionResult> {
  return run(db, actor, "administer", async (tx) => {
    const current = await lockElection(tx, input.electionId, input.version);
    if (!detailsEditable(current.status)) throw new Refused("wrong_status");
    const d = input.details;
    const title = d.title === undefined ? current.title : checkTitle(d.title);
    if (!title) throw new Refused("invalid");
    const next = {
      title,
      onlineVoting: d.onlineVoting ?? current.onlineVoting,
      votingOpensAt: d.votingOpensAt === undefined ? current.votingOpensAt : d.votingOpensAt,
      votingClosesAt: d.votingClosesAt === undefined ? current.votingClosesAt : d.votingClosesAt,
    };
    const opens = next.votingOpensAt;
    const closes = next.votingClosesAt;
    if (opens && closes && closes <= opens) throw new Refused("invalid");
    const before: audit.AuditValues = {};
    const after: audit.AuditValues = {};
    for (const key of ["title", "onlineVoting", "votingOpensAt", "votingClosesAt"] as const) {
      const was = current[key];
      const now = next[key];
      const a = was instanceof Date ? was.toISOString() : was;
      const b = now instanceof Date ? now.toISOString() : now;
      if (a !== b) {
        before[key] = a;
        after[key] = b;
      }
    }
    if (Object.keys(after).length === 0) return {};
    await safeQuery(() =>
      tx
        .update(election)
        .set({ ...next, updatedAt: new Date(), version: current.version + 1 })
        .where(eq(election.id, current.id)),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.update",
      entityType: "election",
      entityId: current.id,
      before,
      after,
      requestId: actor.requestId,
    });
    return {};
  });
}

/**
 * Moves an election one step: open or close nominations, open or close voting, tally, declare
 * the results. Closing voting also shuffles the online ballots into `ballot`, in the same
 * transaction (ADR 0004 §2), unless the election runs check-in only. Tallying needs every
 * contested position's totals confirmed (EL010). Declaring sets each standing candidate's
 * outcome (§7.9): paper plus online at an official election, paper alone at a pilot (D52), and
 * the database records the turnout (D53) and the final result's date.
 */
export async function advanceElection(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; version: number; to: ElectionStatus },
): Promise<ElectionResult<{ ballotsShuffled?: number; electorate?: ElectorateSize }>> {
  if (!Object.hasOwn(TRANSITIONS, input.to)) {
    return mayDo(actor.grants, "administer")
      ? { ok: false, reason: "wrong_status" }
      : { ok: false, reason: "forbidden" };
  }
  const to = input.to as TransitionTarget;
  return run(db, actor, "administer", async (tx) => {
    const current = await lockElection(tx, input.electionId, input.version);
    if (current.status === to) throw new Refused("wrong_status");
    try {
      await safeQuery(() =>
        tx
          .update(election)
          .set({ status: to, updatedAt: new Date(), version: current.version + 1 })
          .where(eq(election.id, current.id)),
      );
    } catch (error) {
      // election_ready_to_vote_check: no voting window, or online voting without a confirmed key.
      if (error instanceof SafeDatabaseError && error.sqlState === "23514") {
        throw new Refused("not_ready");
      }
      throw error;
    }
    // Closing nominations froze the electorate in the same statement (election_freeze_electorate):
    // its size goes in the audit entry, a count only.
    const electorate = to === "NOMINATIONS_CLOSED" ? await electorateSize(tx, current.id) : null;
    const outcomes =
      to === "TALLIED" || to === "RESULTS_DECLARED"
        ? await settleOutcomes(tx, actor, current, to)
        : null;
    await audit.write(tx, {
      actor: staff(actor),
      action: `election.${TRANSITIONS[to]}`,
      entityType: "election",
      entityId: current.id,
      before: { status: current.status },
      after: electorate
        ? { status: to, electorate: { ...electorate } }
        : outcomes
          ? { status: to, ...outcomes }
          : { status: to },
      requestId: actor.requestId,
    });
    if (to === "VOTING_CLOSED" && current.onlineVoting) {
      const { rows } = await safeQuery(() =>
        tx.execute<{ n: number }>(
          sql`SELECT public.shuffle_ballots(${current.id}::uuid, ${actor.userId}, ${actor.requestId ?? null}) AS n`,
        ),
      );
      return { ballotsShuffled: rows[0]!.n };
    }
    return electorate ? { electorate } : {};
  });
}

/**
 * The tally's and the declaration's outcomes, for the audit entry: each position's outcome as
 * candidate ids, never a vote count (D52). At the declaration it also sets each standing
 * candidate's status (§7.9) and reads the turnout the database just recorded (D53).
 */
async function settleOutcomes(
  tx: Transaction,
  actor: ElectionActor,
  current: typeof election.$inferSelect,
  to: "TALLIED" | "RESULTS_DECLARED",
): Promise<audit.AuditValues> {
  const results = resultsOf(
    await readTallies(tx, current.id),
    !current.isPilot && current.onlineVoting,
  );
  const outcomes = Object.fromEntries(results.map((r) => [r.positionId, { ...r.outcome }]));
  if (to === "TALLIED") return { outcomes };
  for (const r of results) {
    const statusOf = (id: string): "ELECTED" | "NOT_ELECTED" | "TIED" => {
      const o = r.outcome;
      if (o.kind === "tied") return o.tied.includes(id) ? "TIED" : "NOT_ELECTED";
      return o.kind !== "vacant" && o.elected === id ? "ELECTED" : "NOT_ELECTED";
    };
    for (const c of r.candidates) {
      const status = statusOf(c.candidateId);
      const [updated] = await safeQuery(() =>
        tx
          .update(candidate)
          .set({ status, updatedAt: new Date(), version: sql`${candidate.version} + 1` })
          .where(eq(candidate.id, c.candidateId))
          .returning({ memberId: candidate.memberId }),
      );
      // A re-run's outcome settles the original's tied candidates (D77); a new tie leaves them
      // tied, for the next re-run.
      if (current.kind === "RERUN" && status !== "TIED" && updated) {
        await settleByRerun(tx, actor, {
          electionId: current.id,
          memberId: updated.memberId,
          status,
        });
      }
    }
  }
  const [turnout] = await safeQuery(() =>
    tx
      .select({
        eligible: electionTurnout.eligible,
        votedOnline: electionTurnout.votedOnline,
        votedManual: electionTurnout.votedManual,
        votedBoth: electionTurnout.votedBoth,
      })
      .from(electionTurnout)
      .where(eq(electionTurnout.electionId, current.id)),
  );
  return { outcomes, turnout: turnout ? { ...turnout } : null };
}

/**
 * Settles the original's tied candidate from a re-run's (D77, database-design.md §7.13): elected
 * when the re-run elected the member, not elected when it didn't or they withdrew. Up the chain,
 * when the re-run's own parent is a re-run that tied. `candidate_guard` allows each change only
 * with that evidence; each is audited as `candidate.settle_by_rerun`.
 */
async function settleByRerun(
  tx: Transaction,
  actor: ElectionActor,
  from: { electionId: string; memberId: string; status: "ELECTED" | "NOT_ELECTED" | "WITHDRAWN" },
): Promise<void> {
  let child = from;
  for (;;) {
    const [rerun] = await safeQuery(() =>
      tx
        .select({
          kind: election.kind,
          parentElectionId: election.parentElectionId,
          rerunPositionId: election.rerunPositionId,
        })
        .from(election)
        .where(eq(election.id, child.electionId)),
    );
    if (rerun?.kind !== "RERUN" || !rerun.parentElectionId || !rerun.rerunPositionId) return;
    const status = child.status === "ELECTED" ? "ELECTED" : "NOT_ELECTED";
    const [settled] = await safeQuery(() =>
      tx
        .update(candidate)
        .set({ status, updatedAt: new Date(), version: sql`${candidate.version} + 1` })
        .where(
          and(
            eq(candidate.positionId, rerun.rerunPositionId!),
            eq(candidate.memberId, child.memberId),
            eq(candidate.status, "TIED"),
          ),
        )
        .returning({ id: candidate.id }),
    );
    if (!settled) return;
    await audit.write(tx, {
      actor: staff(actor),
      action: "candidate.settle_by_rerun",
      entityType: "candidate",
      entityId: settled.id,
      before: { status: "TIED" },
      after: { status, rerunElectionId: child.electionId },
      requestId: actor.requestId,
    });
    child = { electionId: rerun.parentElectionId, memberId: child.memberId, status };
  }
}

// ---------------------------------------------------------------- the public key (ADR 0004 §1)

/**
 * Enters, or replaces, the election's public key while nominations are closed. Replacing it
 * clears the fingerprint confirmation. Election Committee Members only.
 */
export async function setPublicKey(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; version: number; publicKey: Uint8Array },
): Promise<ElectionResult<{ fingerprint: string }>> {
  return run(db, actor, "keysAndBallots", async (tx) => {
    if (!isP256PublicKey(input.publicKey)) throw new Refused("invalid");
    const current = await lockElection(tx, input.electionId, input.version);
    if (current.status !== "NOMINATIONS_CLOSED") throw new Refused("wrong_status");
    const [row] = await safeQuery(() =>
      tx
        .update(election)
        .set({ publicKey: input.publicKey, updatedAt: new Date(), version: current.version + 1 })
        .where(eq(election.id, current.id))
        .returning({ fingerprint: election.publicKeyFingerprint }),
    );
    const fingerprint = formatFingerprint(row!.fingerprint!);
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.set_public_key",
      entityType: "election",
      entityId: current.id,
      before: {
        fingerprint: current.publicKeyFingerprint
          ? formatFingerprint(current.publicKeyFingerprint)
          : null,
      },
      after: { fingerprint },
      requestId: actor.requestId,
    });
    return { fingerprint };
  });
}

/**
 * Records that the keyholders compared the fingerprint their tool showed with the one entered
 * (ADR 0004 §1). Before voting opens it is stored, and voting can't open without it; at close it
 * is checked again and audited. Election Committee Members only.
 */
export async function confirmKeyFingerprint(
  db: DbOrTx,
  actor: ElectionActor,
  input: { electionId: string; fingerprint: string },
): Promise<ElectionResult> {
  return run(db, actor, "keysAndBallots", async (tx) => {
    const typed = readFingerprint(input.fingerprint);
    if (!typed) throw new Refused("invalid");
    const current = await lockElection(tx, input.electionId);
    const stored = current.publicKeyFingerprint;
    if (!stored) throw new Refused("wrong_status");
    if (formatFingerprint(stored).replace(/ /g, "") !== typed) {
      throw new Refused("fingerprint_mismatch");
    }
    let moment: "before_voting" | "at_close";
    if (current.status === "NOMINATIONS_CLOSED") {
      moment = "before_voting";
      await safeQuery(() =>
        tx
          .update(election)
          .set({
            keyConfirmedByUserId: actor.userId,
            keyConfirmedAt: new Date(),
            updatedAt: new Date(),
            version: current.version + 1,
          })
          .where(eq(election.id, current.id)),
      );
    } else if (current.status === "VOTING_CLOSED" || current.status === "TALLIED") {
      moment = "at_close";
    } else {
      throw new Refused("wrong_status");
    }
    await audit.write(tx, {
      actor: staff(actor),
      action: "election.confirm_key_fingerprint",
      entityType: "election",
      entityId: current.id,
      after: { fingerprint: formatFingerprint(stored), moment },
      requestId: actor.requestId,
    });
    return {};
  });
}

// ---------------------------------------------------------------- nominations

export interface Nomination {
  positionId: string;
  memberId: string;
  /** D17: nominated beforehand, or from the floor by the presiding officer. */
  source: "PRE" | "FLOOR";
  nominatedByMemberId: string;
  secondedByMemberId: string;
  /** A floor nominee may accept on the spot. */
  accepted?: boolean;
}

/**
 * Enters a nomination while nominations are open. Refused for an election committee member
 * (D62), for a member already elected in the round (D56), and for a member who already stands
 * in the round, naming where (D56, invariant 8).
 */
export async function nominate(
  db: DbOrTx,
  actor: ElectionActor,
  input: Nomination,
): Promise<ElectionResult<{ candidateId: string }> | AlreadyStanding> {
  const ids = [
    input.positionId,
    input.memberId,
    input.nominatedByMemberId,
    input.secondedByMemberId,
  ];
  if (!mayDo(actor.grants, "administer")) return { ok: false, reason: "forbidden" };
  if (!ids.every((id) => UUID.test(id))) return { ok: false, reason: "not_found" };
  try {
    return await run(db, actor, "administer", async (tx) => {
      const status = input.accepted ? "ACCEPTED" : "NOMINATED";
      const [pos] = await safeQuery(() =>
        tx
          .select({ electionId: position.electionId })
          .from(position)
          .where(eq(position.id, input.positionId)),
      );
      if (!pos) throw new Refused("not_found");
      const [row] = await safeQuery(() =>
        tx
          .insert(candidate)
          .values({
            positionId: input.positionId,
            electionId: pos.electionId,
            memberId: input.memberId,
            source: input.source,
            nominatedByMemberId: input.nominatedByMemberId,
            secondedByMemberId: input.secondedByMemberId,
            status,
            enteredByUserId: actor.userId,
          })
          .returning({ id: candidate.id }),
      );
      await audit.write(tx, {
        actor: staff(actor),
        action: "candidate.nominate",
        entityType: "candidate",
        entityId: row!.id,
        after: {
          electionId: pos.electionId,
          positionId: input.positionId,
          memberId: input.memberId,
          source: input.source,
          nominatedByMemberId: input.nominatedByMemberId,
          secondedByMemberId: input.secondedByMemberId,
          status,
        },
        requestId: actor.requestId,
      });
      return { candidateId: row!.id };
    });
  } catch (error) {
    if (error instanceof SafeDatabaseError && error.sqlState === "23505") {
      if (error.constraint === "candidate_one_per_round_uq") {
        return alreadyStanding(db, input.memberId, input.positionId);
      }
      return { ok: false, reason: "already_nominated" };
    }
    throw error;
  }
}

/** Where a member already stands in the round of `positionId` (D56). */
async function alreadyStanding(
  db: DbOrTx,
  memberId: string,
  positionId: string,
): Promise<AlreadyStanding> {
  const [row] = await safeQuery(() =>
    db
      .select({ election: election.title, position: position.title })
      .from(candidate)
      .innerJoin(position, eq(position.id, candidate.positionId))
      .innerJoin(election, eq(election.id, candidate.electionId))
      .where(
        and(
          eq(candidate.memberId, memberId),
          inArray(candidate.status, ["NOMINATED", "ACCEPTED", "TIED", "ELECTED"]),
          sql`${candidate.roundId} = (SELECT e.round_id FROM ${election} e JOIN ${position} p ON p.election_id = e.id WHERE p.id = ${positionId})`,
        ),
      ),
  );
  return {
    ok: false,
    reason: "already_standing",
    election: row?.election ?? "",
    position: row?.position ?? "",
  };
}

async function changeCandidacy(
  db: DbOrTx,
  actor: ElectionActor,
  candidateId: string,
  to: "ACCEPTED" | "WITHDRAWN",
  verb: "accept" | "withdraw",
): Promise<ElectionResult> {
  return run(db, actor, "administer", async (tx) => {
    if (!UUID.test(candidateId)) throw new Refused("not_found");
    const [row] = await safeQuery(() =>
      tx.select().from(candidate).where(eq(candidate.id, candidateId)).for("no key update"),
    );
    if (!row) throw new Refused("not_found");
    await safeQuery(() =>
      tx
        .update(candidate)
        .set({ status: to, updatedAt: new Date(), version: row.version + 1 })
        .where(eq(candidate.id, candidateId)),
    );
    await audit.write(tx, {
      actor: staff(actor),
      action: `candidate.${verb}`,
      entityType: "candidate",
      entityId: candidateId,
      before: { status: row.status },
      after: { status: to },
      requestId: actor.requestId,
    });
    // A tied candidate who withdraws from the re-run is not elected in the original (D56, D77).
    if (row.inRerun && to === "WITHDRAWN") {
      await settleByRerun(tx, actor, {
        electionId: row.electionId,
        memberId: row.memberId,
        status: to,
      });
    }
    return {};
  });
}

/** Records that a nominee accepted, while nominations are open. */
export function acceptCandidacy(db: DbOrTx, actor: ElectionActor, candidateId: string) {
  return changeCandidacy(db, actor, candidateId, "ACCEPTED", "accept");
}

/** Records that a nominee declined or withdrew, while nominations are open. */
export function withdrawCandidacy(db: DbOrTx, actor: ElectionActor, candidateId: string) {
  return changeCandidacy(db, actor, candidateId, "WITHDRAWN", "withdraw");
}

// ---------------------------------------------------------------- the electorate (#33)

/** How many may vote: in all, online (a personal phone, E1) and manually. Counts only. */
export interface ElectorateSize {
  eligible: number;
  online: number;
  manual: number;
}

function size(eligible: number, online: number): ElectorateSize {
  return { eligible, online, manual: eligible - online };
}

/** The frozen electorate's size (after nominations close). */
async function electorateSize(db: DbOrTx, electionId: string): Promise<ElectorateSize> {
  const [row] = await safeQuery(() =>
    db
      .select({
        eligible: sql<number>`count(*)::int`,
        online: sql<number>`(count(*) FILTER (WHERE ${electorateEntry.remoteAllowed}))::int`,
      })
      .from(electorateEntry)
      .where(eq(electorateEntry.electionId, electionId)),
  );
  return size(row?.eligible ?? 0, row?.online ?? 0);
}

/**
 * The electorate as the committee sees it on the election's page: frozen once nominations
 * close; while they are open, how many the freeze would take now (D22, D54, D71), from the same
 * function the freeze uses, and which candidates are in it, so the committee sees before
 * closing who would refuse the close (invariant 6, EL007); nothing before. After the freeze
 * every accepted candidate is in it, so candidates aren't marked then.
 */
async function electorateFor(
  db: DbOrTx,
  row: typeof election.$inferSelect,
): Promise<{ electorate: ElectionDetail["electorate"]; eligibleCandidates: Set<string> | null }> {
  // Before nominations open there is none; once removed (D51, §7.10), the turnout keeps its size.
  if (row.status === "DRAFT" || row.recordsRemovedAt) {
    return { electorate: null, eligibleCandidates: null };
  }
  if (row.status !== "NOMINATIONS_OPEN") {
    return {
      electorate: { frozen: true, ...(await electorateSize(db, row.id)) },
      eligibleCandidates: null,
    };
  }
  // One call of the function gives the counts and the candidates in it.
  const { rows } = await safeQuery(() =>
    db.execute<{ eligible: number; online: number; candidates: string[] }>(
      sql`SELECT count(*)::int AS eligible,
                 (count(*) FILTER (WHERE x.remote_allowed))::int AS online,
                 coalesce(array_agg(x.member_id::text) FILTER (WHERE x.member_id IN (
                   SELECT c.member_id FROM public.candidate c
                    WHERE c.election_id = ${row.id}::uuid)), '{}') AS candidates
            FROM public.electorate_members(${row.id}::uuid) x`,
    ),
  );
  const counts = rows[0];
  return {
    electorate: { frozen: false, ...size(counts?.eligible ?? 0, counts?.online ?? 0) },
    eligibleCandidates: new Set(counts?.candidates ?? []),
  };
}

// ---------------------------------------------------------------- reading

export interface ElectionSummary {
  id: string;
  roundId: string | null;
  isPilot: boolean;
  title: string;
  scopeType: "HBC" | "DEPARTMENT" | "PARISH";
  hbcId: string | null;
  departmentId: string | null;
  status: ElectionStatus;
  onlineVoting: boolean;
  votingOpensAt: Date | null;
  votingClosesAt: Date | null;
  nominationsOpenedAt: Date | null;
  fingerprint: string | null;
  keyConfirmed: boolean;
  /** A re-run decides one tied position of its parent (D77). */
  kind: "REGULAR" | "RERUN";
  version: number;
}

export interface ElectionDetail extends ElectionSummary {
  /**
   * Null while DRAFT; a preview while nominations are open; frozen once they close (#33); null
   * again once removed a week after the result (D51), when the turnout keeps the count.
   */
  electorate: (ElectorateSize & { frozen: boolean }) | null;
  /**
   * An HBC or department election's list check (D58, #139): whether it is recorded; null for
   * the parish, which has none, and once D51's removal took it.
   */
  listCheckRecorded: boolean | null;
  /** A re-run's: the election and position whose tie it decides (D77). */
  rerunOf: { electionId: string; title: string; position: string } | null;
  positions: {
    id: string;
    title: string;
    /** The re-run created for this position's tie, if any (D77). */
    rerun: { electionId: string; title: string; status: ElectionStatus } | null;
    candidates: {
      id: string;
      memberId: string;
      name: string | null;
      source: "PRE" | "FLOOR";
      status: (typeof candidate.$inferSelect)["status"];
      /** Would be in the electorate: only while nominations are open, null otherwise. */
      inElectorate: boolean | null;
    }[];
  }[];
}

export function summary(row: typeof election.$inferSelect): ElectionSummary {
  return {
    id: row.id,
    roundId: row.roundId,
    isPilot: row.isPilot,
    title: row.title,
    scopeType: row.scopeType,
    hbcId: row.hbcId,
    departmentId: row.departmentId,
    status: row.status,
    onlineVoting: row.onlineVoting,
    votingOpensAt: row.votingOpensAt,
    votingClosesAt: row.votingClosesAt,
    nominationsOpenedAt: row.nominationsOpenedAt,
    fingerprint: row.publicKeyFingerprint ? formatFingerprint(row.publicKeyFingerprint) : null,
    keyConfirmed: row.keyConfirmedAt !== null,
    kind: row.kind,
    version: row.version,
  };
}

/** Every round, newest first, for the list and for choosing one. A list: not recorded (D31). */
export async function listRounds(
  db: DbOrTx,
  actor: ElectionActor,
): Promise<ElectionResult<{ rounds: { id: string; title: string }[] }>> {
  if (!mayDo(actor.grants, "administer")) return { ok: false, reason: "forbidden" };
  const rounds = await safeQuery(() =>
    db
      .select({ id: electionRound.id, title: electionRound.title })
      .from(electionRound)
      .orderBy(sql`${electionRound.createdAt} DESC`, asc(electionRound.title)),
  );
  return { ok: true, rounds };
}

const MEMBER_SEARCH_LIMIT = 20;

/** A member as the nomination and committee pickers show them: never a phone number. */
export interface MemberChoice {
  memberId: string;
  fullName: string;
  fwoNumber: string;
  hbcName: string;
}

/**
 * Finds members to pick as a candidate, nominator or seconder, or as the member record of a new
 * Election Committee Member (D62): by FWO number (leading zeros don't count, D61) or part of
 * the name, among records that are ACTIVE or INACTIVE (D71). Never by phone, and no phone is
 * returned. Whether the member may stand is the
 * database's to refuse (§7.2). Records `member.search` with the number of results, never the
 * terms (D31); the terms must never reach a URL or a log (rule 2).
 */
export async function findMembers(
  db: DbOrTx,
  actor: ElectionActor,
  input: { query: string },
): Promise<ElectionResult<{ members: MemberChoice[]; total: number }>> {
  if (!mayDo(actor.grants, "administer")) return { ok: false, reason: "forbidden" };
  const query = input.query.trim().replace(/\s+/g, " ");
  const digitsOnly = /^[0-9]+$/.test(query);
  const length = [...query].length;
  if (length < (digitsOnly ? 1 : 2) || length > 120) return { ok: false, reason: "invalid" };

  const matches: SQL[] = [];
  const fwoNumber = readFwoNumber(query);
  if (fwoNumber !== null) matches.push(eq(member.fwoNumber, fwoNumber));
  if (/\p{L}/u.test(query)) {
    const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`);
    matches.push(ilike(member.fullName, `%${escaped}%`));
  }
  // Only records that are ACTIVE or INACTIVE (D71): a closed record, such as a member who has
  // died or transferred out, is never shown or picked. Nor one whose name D45 has removed.
  const where = and(
    inArray(member.status, ["ACTIVE", "INACTIVE"]),
    isNotNull(member.fullName),
    matches.length ? or(...matches) : sql`false`,
  );
  const openPeriod = and(
    eq(memberHbcAssignment.memberId, member.id),
    isNull(memberHbcAssignment.validTo),
  );
  const [rows, [totals]] = await Promise.all([
    safeQuery(() =>
      db
        .select({
          memberId: member.id,
          fullName: member.fullName,
          fwoNumber: member.fwoNumber,
          hbcName: hbc.name,
        })
        .from(member)
        .innerJoin(memberHbcAssignment, openPeriod)
        .innerJoin(hbc, eq(hbc.id, memberHbcAssignment.hbcId))
        .where(where)
        .orderBy(asc(member.fullName), asc(member.id))
        .limit(MEMBER_SEARCH_LIMIT),
    ),
    safeQuery(() =>
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(member)
        .innerJoin(memberHbcAssignment, openPeriod)
        .where(where),
    ),
  ]);
  const total = totals?.n ?? 0;
  await audit.recordAccess(db, {
    actor: staff(actor),
    kind: "search",
    entityType: "member",
    results: total,
    requestId: actor.requestId,
  });
  return {
    ok: true,
    total,
    members: rows.map((r) => ({ ...r, fullName: r.fullName ?? "" })),
  };
}

/** Every election, newest first. A list: not recorded (D31). */
export async function listElections(
  db: DbOrTx,
  actor: ElectionActor,
): Promise<ElectionResult<{ elections: ElectionSummary[] }>> {
  if (!mayDo(actor.grants, "administer")) return { ok: false, reason: "forbidden" };
  const rows = await safeQuery(() =>
    db
      .select()
      .from(election)
      .orderBy(sql`${election.createdAt} DESC`, asc(election.title)),
  );
  return { ok: true, elections: rows.map(summary) };
}

/** One election with its positions and nominations, in order. */
export async function getElection(
  db: DbOrTx,
  actor: ElectionActor,
  electionId: string,
): Promise<ElectionResult<{ election: ElectionDetail }>> {
  if (!mayDo(actor.grants, "administer")) return { ok: false, reason: "forbidden" };
  if (!UUID.test(electionId)) return { ok: false, reason: "not_found" };
  const [row] = await safeQuery(() =>
    db.select().from(election).where(eq(election.id, electionId)),
  );
  if (!row) return { ok: false, reason: "not_found" };
  const positions = await safeQuery(() =>
    db
      .select({ id: position.id, title: position.title })
      .from(position)
      .where(eq(position.electionId, electionId))
      .orderBy(asc(position.sortOrder)),
  );
  const candidates = await safeQuery(() =>
    db
      .select({
        id: candidate.id,
        positionId: candidate.positionId,
        memberId: candidate.memberId,
        name: member.fullName,
        source: candidate.source,
        status: candidate.status,
      })
      .from(candidate)
      .innerJoin(member, eq(member.id, candidate.memberId))
      .where(eq(candidate.electionId, electionId))
      // In the order entered. Candidates entered together, as a re-run's are in one transaction
      // (one `now()`), are listed by name, as on the ballot, so the order never changes (#260).
      .orderBy(asc(candidate.createdAt), asc(member.fullName), asc(candidate.id)),
  );
  const reruns = await safeQuery(() =>
    db
      .select({
        electionId: election.id,
        title: election.title,
        status: election.status,
        positionId: election.rerunPositionId,
      })
      .from(election)
      .where(eq(election.parentElectionId, electionId)),
  );
  const [parent] =
    row.parentElectionId && row.rerunPositionId
      ? await safeQuery(() =>
          db
            .select({ electionId: election.id, title: election.title, position: position.title })
            .from(election)
            .innerJoin(position, eq(position.electionId, election.id))
            .where(
              and(eq(election.id, row.parentElectionId!), eq(position.id, row.rerunPositionId!)),
            ),
        )
      : [];
  const rerunFor = (positionId: string) => {
    const r = reruns.find((x) => x.positionId === positionId);
    return r ? { electionId: r.electionId, title: r.title, status: r.status } : null;
  };
  const { electorate, eligibleCandidates } = await electorateFor(db, row);
  const listCheckRecorded =
    (row.scopeType === "HBC" || row.scopeType === "DEPARTMENT") &&
    row.kind === "REGULAR" &&
    !row.recordsRemovedAt
      ? (
          await safeQuery(() =>
            db
              .select({ id: electionListCheck.electionId })
              .from(electionListCheck)
              .where(eq(electionListCheck.electionId, row.id)),
          )
        ).length > 0
      : null;
  return {
    ok: true,
    election: {
      ...summary(row),
      electorate,
      listCheckRecorded,
      rerunOf: parent ?? null,
      positions: positions.map((p) => ({
        ...p,
        rerun: rerunFor(p.id),
        candidates: candidates
          .filter((c) => c.positionId === p.id)
          .map(({ positionId: _, ...c }) => ({
            ...c,
            inElectorate: eligibleCandidates ? eligibleCandidates.has(c.memberId) : null,
          })),
      })),
    },
  };
}
