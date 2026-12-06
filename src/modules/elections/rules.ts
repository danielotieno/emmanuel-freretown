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

/** A re-run's title (D77): the original's, then the position. At most 120 characters. */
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
/** D53: a complaint about a result is raised within 5 days of the final result. */
const COMPLAINT_DAYS = 5;
const DAY_MS = 86_400_000;

/**
 * Whether members see an official election's per-candidate counts on /vote (D57, D80): from its
 * declaration until 5 days after its family's final result (D53, D77), the complaint window.
 * While a re-run is awaited (`finalResultAt` null) the window hasn't started, so they are shown.
 * Never once the counts are removed (D52): only who was elected and the totals are left.
 */
export function memberSeesCounts(
  state: { finalResultAt: Date | null; recordsRemoved: boolean },
  now: Date,
): boolean {
  if (state.recordsRemoved) return false;
  if (state.finalResultAt === null) return true;
  return now.getTime() < state.finalResultAt.getTime() + COMPLAINT_DAYS * DAY_MS;
}

/**
 * A declared election, as the removal needs to see it (database-design.md §7.10, §7.13): with its
 * family, the election and its re-runs, as `election_final_result` sees them.
 */
export interface RemovalState {
  /**
   * The final result's date: the latest declaration in the family, the last re-run's (D51, D77);
   * at a pilot, the paper result's.
   */
  finalResultAt: Date;
  recordsRemovedAt: Date | null;
  nominationsRemovedAt: Date | null;
  /** A complaint about the result, or about a re-run's, is open (D53, D74, D77). */
  complaintOpen: boolean;
  /**
   * An official election's tie isn't decided yet: a re-run is due, under way, or tied again
   * (D51, D77). A pilot's tie never waits: the paper rules settled it (D75).
   */
  awaitingRerun: boolean;
}

export type RemovalStep = "records" | "nominations";

export type RemovalPlan =
  /** Due now, in this order. */
  | { kind: "due"; steps: RemovalStep[] }
  /** Due, but a complaint holds it until it is settled (D53). */
  | { kind: "held"; steps: RemovalStep[] }
  /** An official election's tie waits for its re-run's result: nothing is due yet (D51, D77). */
  | { kind: "awaiting_rerun" }
  /** Nothing is due yet; the next removal falls due at `next`. */
  | { kind: "not_yet"; next: Date }
  /** Both removals are done. */
  | { kind: "done" };

/** When a removal falls due: strictly more than `days` after the final result, as the SQL has it. */
export function removalDueAt(finalResultAt: Date, step: RemovalStep): Date {
  const days = step === "records" ? RECORDS_KEPT_DAYS : NOMINATIONS_KEPT_DAYS;
  return new Date(finalResultAt.getTime() + days * DAY_MS);
}

/**
 * What the removal does with a declared election at `now`, by the rules
 * `remove_election_records` and `remove_election_nominations` enforce themselves (§7.10, §7.13):
 * the one-week removal when the final result is more than 7 days old, no complaint is open and no
 * re-run is awaited; the two-week one after it, when the final result is more than 14 days old
 * and no complaint is open. Both may fall due together, when a hold ends after two weeks.
 */
export function removalPlan(state: RemovalState, now: Date): RemovalPlan {
  if (state.recordsRemovedAt && state.nominationsRemovedAt) return { kind: "done" };
  if (state.awaitingRerun) return { kind: "awaiting_rerun" };
  const past = (step: RemovalStep) =>
    now.getTime() > removalDueAt(state.finalResultAt, step).getTime();
  const steps: RemovalStep[] = [];
  if (!state.recordsRemovedAt) {
    if (!past("records")) {
      return { kind: "not_yet", next: removalDueAt(state.finalResultAt, "records") };
    }
    steps.push("records");
  }
  if (!past("nominations")) {
    if (steps.length === 0) {
      return { kind: "not_yet", next: removalDueAt(state.finalResultAt, "nominations") };
    }
  } else {
    steps.push("nominations");
  }
  return state.complaintOpen ? { kind: "held", steps } : { kind: "due", steps };
}
