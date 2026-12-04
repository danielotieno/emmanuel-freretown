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

/**
 * The transitions the staff portal makes in #32, and their audit verbs. TALLIED and
 * RESULTS_DECLARED come with the results (#36).
 */
export const TRANSITIONS = {
  NOMINATIONS_OPEN: "open_nominations",
  NOMINATIONS_CLOSED: "close_nominations",
  VOTING_OPEN: "open_voting",
  VOTING_CLOSED: "close_voting",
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

/** Who may do what (database-design.md §7.4). */
export const ELECTION_WORK = {
  /**
   * Rounds and elections, nominations (floor ones as presiding officer), acceptance and
   * withdrawal, and every transition: Election Committee Member or Super Administrator.
   */
  administer: ["ELECTION_COMMITTEE_MEMBER", "SUPER_ADMIN"],
  /**
   * The public key, the fingerprint confirmation, counting and exporting ballots: Election
   * Committee Member only. ADR 0004 §5 keeps the technical lead, a Super Administrator, out.
   */
  keysAndBallots: "ELECTION_COMMITTEE_MEMBER",
  /**
   * Election day: checking members in, and entering and confirming paper totals. Election
   * Committee Member only; there is no separate officer role (D72).
   */
  electionDay: "ELECTION_COMMITTEE_MEMBER",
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
