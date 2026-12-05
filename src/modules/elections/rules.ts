/**
 * Elections rules with no database (domain-model.md §4, database-design.md §7): the position
 * templates, the lifecycle, who may do what, and the fingerprint format.
 */
import { ELECTION_STATUSES } from "../../db/schema";
import { isAllowed, type RoleGrant, type RoleRequirement } from "../access";

export { ELECTION_STATUSES };
export type ElectionStatus = (typeof ELECTION_STATUSES)[number];

export type ScopeType = "HBC" | "DEPARTMENT" | "PARISH";
export type ElectionScope =
  | { type: "HBC"; hbcId: string }
  | { type: "DEPARTMENT"; departmentId: string }
  | { type: "PARISH" };

/**
 * Positions per election (D55, D16): one seat and one vote each, in this order. Appointed and
 * ex officio PCC seats are not run by the system (E5).
 */
export const POSITION_TEMPLATES: Record<ScopeType, readonly string[]> = {
  HBC: ["Chairperson", "Vice Chairperson", "Secretary", "Assistant Secretary", "Treasurer"],
  DEPARTMENT: ["Chairperson", "Vice Chairperson", "Secretary", "Treasurer"],
  PARISH: ["Parish Secretary", "Parish Treasurer", "People's Warden"],
};

/** The status after `status`, or null at the end of the lifecycle. */
export function nextStatus(status: ElectionStatus): ElectionStatus | null {
  return ELECTION_STATUSES[ELECTION_STATUSES.indexOf(status) + 1] ?? null;
}

/** The transitions the staff portal makes, and their audit verbs. */
export const TRANSITIONS = {
  NOMINATIONS_OPEN: "open_nominations",
  NOMINATIONS_CLOSED: "close_nominations",
  VOTING_OPEN: "open_voting",
  VOTING_CLOSED: "close_voting",
  TALLIED: "tally",
  RESULTS_DECLARED: "declare_results",
} as const satisfies Partial<Record<ElectionStatus, string>>;
export type TransitionTarget = keyof typeof TRANSITIONS;

/** Up to NOMINATIONS_CLOSED, an election's title, voting window and online voting may change. */
export function detailsEditable(status: ElectionStatus): boolean {
  return ELECTION_STATUSES.indexOf(status) <= ELECTION_STATUSES.indexOf("NOMINATIONS_CLOSED");
}

/**
 * E3: a position with a single accepted candidate when nominations close is filled unopposed,
 * and one with none is left vacant; only positions with two or more go on the ballot.
 */
export function contestedPositions<P extends { acceptedCandidates: number }>(
  positions: readonly P[],
): P[] {
  return positions.filter((p) => p.acceptedCandidates >= 2);
}

/**
 * A position's standing candidates: those not withdrawn. ACCEPTED until the results are
 * declared, then ELECTED, NOT_ELECTED or TIED; none is NOMINATED once nominations close
 * (database-design.md §7.9).
 */
export const STANDING_STATUSES = ["ACCEPTED", "TIED", "ELECTED", "NOT_ELECTED"] as const;

/** How a position ends at the declaration (E3, §7.9), by candidate id. */
export type Outcome =
  /** No standing candidate: the position stays vacant. */
  | { kind: "vacant" }
  /** One standing candidate, elected without a vote (E3). */
  | { kind: "unopposed"; elected: string }
  /** The most votes. */
  | { kind: "elected"; elected: string }
  /** Two or more share the most votes: a re-run between them decides (E3, #228). */
  | { kind: "tied"; tied: string[] };

/**
 * The outcome of a position from its standing candidates and their votes. `votes` is needed for
 * a contested position (two or more), with a count for each of them; a missing count is 0.
 */
export function outcomeOf(
  candidateIds: readonly string[],
  votes: Readonly<Record<string, number>> | null,
): Outcome {
  if (candidateIds.length === 0) return { kind: "vacant" };
  if (candidateIds.length === 1) return { kind: "unopposed", elected: candidateIds[0]! };
  if (!votes) throw new Error("a contested position needs its votes");
  const count = (id: string) => votes[id] ?? 0;
  const most = Math.max(...candidateIds.map(count));
  const top = candidateIds.filter((id) => count(id) === most);
  return top.length === 1 ? { kind: "elected", elected: top[0]! } : { kind: "tied", tied: top };
}

/** Each candidate's votes from two tallies added together (paper and online, §7.9). */
export function addVotes(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): Record<string, number> {
  const sum: Record<string, number> = { ...a };
  for (const [id, n] of Object.entries(b)) sum[id] = (sum[id] ?? 0) + n;
  return sum;
}

/** The candidates an outcome puts first: the one elected, or those tied. */
function winners(outcome: Outcome): string[] {
  switch (outcome.kind) {
    case "vacant":
      return [];
    case "unopposed":
    case "elected":
      return [outcome.elected];
    case "tied":
      return [...outcome.tied].sort();
  }
}

/**
 * A pilot's comparison with paper (Q27, §7.9): online and paper agree on a position when the
 * same candidate wins, or the same candidates tie. Counts can't match: some members vote both
 * ways, and at a pilot people outside the electorate vote on paper (D72).
 */
export function sameWinner(online: Outcome, paper: Outcome): boolean {
  const a = winners(online);
  const b = winners(paper);
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Who may do what (database-design.md §7.4). */
export const ELECTION_WORK = {
  /**
   * Rounds and elections, nominations (floor ones as presiding officer), acceptance and
   * withdrawal, and every transition, the tally and the declaration of results among them
   * (#36): Election Committee Member or Super Administrator.
   */
  administer: ["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"],
  /**
   * The public key, the fingerprint confirmation, counting and exporting ballots, entering and
   * confirming online totals, a pilot's comparison with paper, and the key's destruction
   * (#36): Election Committee Member only. ADR 0004 §5 keeps the technical lead, a Super
   * Administrator, out.
   */
  keysAndBallots: "ELECTION_COMMITTEE_MEMBER",
  /**
   * Election day: checking members in, and entering and confirming paper totals. Election
   * Committee Member only; there is no separate officer role (D72).
   */
  electionDay: "ELECTION_COMMITTEE_MEMBER",
  /**
   * The safeguards (D58, D62, #139): printing an HBC's or department's list, recording its list
   * check, and the integrity report. Election Committee Member only: D62 gives this system
   * access to no one else.
   */
  safeguards: "ELECTION_COMMITTEE_MEMBER",
} as const satisfies Record<string, RoleRequirement>;
export type ElectionWork = keyof typeof ELECTION_WORK;

export function mayDo(grants: readonly RoleGrant[], work: ElectionWork): boolean {
  return isAllowed(grants, ELECTION_WORK[work]);
}

/** An election's or round's title: NFC, trimmed, single spaces, 2–120 characters. */
export function checkTitle(input: string): string | null {
  const value = input.normalize("NFC").trim().replace(/\s+/g, " ");
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const length = [...value].length;
  return length >= 2 && length <= 120 ? value : null;
}

/** ADR 0004 §1: a raw uncompressed P-256 point, 65 bytes starting 0x04. */
export function isP256PublicKey(key: Uint8Array): boolean {
  return key.length === 65 && key[0] === 0x04;
}

/**
 * The key pinned for `electionId` in a release's `ELECTION_PUBLIC_KEYS` (ADR 0004 §1): an
 * object from election id to the key's 65 bytes in hex or base64, or the same object as JSON
 * text (`.dev.vars` holds only strings). Null when none is pinned or it isn't a P-256 key.
 */
export function pinnedKeyFor(pins: unknown, electionId: string): Uint8Array | null {
  if (typeof pins === "string") {
    try {
      pins = JSON.parse(pins);
    } catch {
      return null;
    }
  }
  if (!pins || typeof pins !== "object" || !Object.hasOwn(pins, electionId)) return null;
  const value = (pins as Record<string, unknown>)[electionId];
  return typeof value === "string" ? readPublicKey(value) : null;
}

/**
 * A public key as pasted into the portal: the 65 bytes in hex (130 digits; spaces, colons and
 * line breaks don't matter) or in base64, either alphabet. Null unless it is a P-256 point.
 */
export function readPublicKey(input: string): Uint8Array | null {
  const text = input.replace(/[\s:]+/g, "");
  let bytes: Uint8Array;
  if (/^[0-9a-fA-F]{130}$/.test(text)) {
    bytes = Uint8Array.from(text.match(/../g)!, (pair) => parseInt(pair, 16));
  } else if (/^[A-Za-z0-9+/_-]{87}=?$/.test(text)) {
    try {
      const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/").replace(/=$/, ""));
      bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    } catch {
      return null;
    }
  } else {
    return null;
  }
  return isP256PublicKey(bytes) ? bytes : null;
}

/**
 * A fingerprint as the portal shows it and the keyholders' tool does: the first 16 bytes of the
 * key's SHA-256, in hex, in groups of four characters (ADR 0004 §1).
 */
export function formatFingerprint(bytes: Uint8Array): string {
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.replace(/(.{4})(?!$)/g, "$1 ");
}

/** A fingerprint as typed: spaces and case don't matter. Null unless it is 32 hex digits. */
export function readFingerprint(input: string): string | null {
  const hex = input.replace(/\s+/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

/** Computes a public key's fingerprint, as the database's generated column does. */
export async function fingerprintOf(key: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", key as Uint8Array<ArrayBuffer>);
  return new Uint8Array(digest).slice(0, 16);
}

// ---------------------------------------------------------------- removal (D51–D53, #121)

/** D51, D52: who voted, the electorate, per-candidate counts and ballots go after a week. */
const RECORDS_KEPT_DAYS = 7;
/** D52: nominations, and unsuccessful candidates, go after two weeks. */
const NOMINATIONS_KEPT_DAYS = 14;
const DAY_MS = 86_400_000;

/** A declared election, as the removal needs to see it (database-design.md §7.10). */
export interface RemovalState {
  /** The final result's date (at a pilot, the paper result's). */
  resultsDeclaredAt: Date;
  recordsRemovedAt: Date | null;
  nominationsRemovedAt: Date | null;
  /** A complaint about the result is open (D53, D74). */
  complaintOpen: boolean;
  /**
   * A candidate is TIED. At an official election a re-run decides, and its result is the final
   * one (D51, #228). At a pilot the paper rules settled it, so the declared result is final.
   */
  tied: boolean;
  isPilot: boolean;
}

export type RemovalStep = "records" | "nominations";

export type RemovalPlan =
  /** Due now, in this order. */
  | { kind: "due"; steps: RemovalStep[] }
  /** Due, but a complaint holds it until it is settled (D53). */
  | { kind: "held"; steps: RemovalStep[] }
  /** An official election's tie waits for the re-run's result: nothing is due from this one (D51). */
  | { kind: "awaiting_rerun" }
  /** Nothing is due yet; the next removal falls due at `next`. */
  | { kind: "not_yet"; next: Date }
  /** Both removals are done. */
  | { kind: "done" };

/** When a removal falls due: strictly more than `days` after the declaration, as the SQL has it. */
export function removalDueAt(resultsDeclaredAt: Date, step: RemovalStep): Date {
  const days = step === "records" ? RECORDS_KEPT_DAYS : NOMINATIONS_KEPT_DAYS;
  return new Date(resultsDeclaredAt.getTime() + days * DAY_MS);
}

/**
 * What the removal does with a declared election at `now`, by the rules
 * `remove_election_records` and `remove_election_nominations` enforce themselves (§7.10): the
 * one-week removal when the result is more than 7 days old, no complaint is open and, at an
 * official election, no candidate is tied; the two-week one after it, when the result is more
 * than 14 days old and no complaint is open. Both may fall due together, when a hold ends after
 * two weeks.
 */
export function removalPlan(state: RemovalState, now: Date): RemovalPlan {
  if (state.recordsRemovedAt && state.nominationsRemovedAt) return { kind: "done" };
  if (!state.recordsRemovedAt && state.tied && !state.isPilot) return { kind: "awaiting_rerun" };
  const past = (step: RemovalStep) =>
    now.getTime() > removalDueAt(state.resultsDeclaredAt, step).getTime();
  const steps: RemovalStep[] = [];
  if (!state.recordsRemovedAt) {
    if (!past("records")) {
      return { kind: "not_yet", next: removalDueAt(state.resultsDeclaredAt, "records") };
    }
    steps.push("records");
  }
  if (!past("nominations")) {
    if (steps.length === 0) {
      return { kind: "not_yet", next: removalDueAt(state.resultsDeclaredAt, "nominations") };
    }
  } else {
    steps.push("nominations");
  }
  return state.complaintOpen ? { kind: "held", steps } : { kind: "due", steps };
}
