import type {
  ElectionDetail,
  ElectionRefusal,
  ElectionStatus,
  SignerRole,
} from "@/modules/elections";

/** An election's status in words. Staff screens are English-only (NFR-5). */
export const STATUS_NAMES: Record<ElectionStatus, string> = {
  DRAFT: "Draft",
  NOMINATIONS_OPEN: "Nominations open",
  NOMINATIONS_CLOSED: "Nominations closed",
  VOTING_OPEN: "Voting open",
  VOTING_CLOSED: "Voting closed",
  TALLIED: "Tallied",
  RESULTS_DECLARED: "Results declared",
};

type CandidateStatus = ElectionDetail["positions"][number]["candidates"][number]["status"];

export const CANDIDATE_STATUS_NAMES: Record<CandidateStatus, string> = {
  NOMINATED: "Waiting for their answer",
  ACCEPTED: "Accepted",
  WITHDRAWN: "Withdrawn",
  TIED: "Tied",
  ELECTED: "Elected",
  NOT_ELECTED: "Not elected",
};

/** After a change on an election's page: what happened, by the code in the URL. */
export const DONE_MESSAGES: Record<string, string> = {
  created: "Election created as a draft. Check its details, then open nominations.",
  NOMINATIONS_OPEN: "Nominations are open.",
  NOMINATIONS_CLOSED: "Nominations are closed. The candidates and the list of voters are fixed.",
  VOTING_OPEN: "Voting is open.",
  VOTING_CLOSED: "Voting is closed.",
  TALLIED: "Tallied. Check each position's result, then declare the results.",
  RESULTS_DECLARED:
    "The results are declared. A complaint about them must be raised within 5 days.",
  nominated: "Nomination entered.",
  accepted: "Recorded: the nominee accepted.",
  withdrawn: "Recorded: the nomination is withdrawn.",
  round: "Round created. Elections can now be added to it.",
  complaint_open:
    "Recorded: a complaint is open. Nothing more about this election is removed until it is settled.",
  rerun:
    "Re-run created, with its nominations open and the tied candidates entered. A candidate may still withdraw. Set the voting window, from tomorrow on, then close nominations.",
  complaint_settled:
    "Recorded: the complaint is settled. What has fallen due is removed at the next daily run.",
};

/** Why the elections module refused, in words. Codes only ever travel in a URL. */
export const REFUSAL_MESSAGES: Partial<Record<ElectionRefusal, string>> = {
  forbidden: "Your role doesn't allow that.",
  not_found: "That can't be found any more. Reload the page.",
  invalid: "Check what you entered and try again.",
  wrong_status: "That isn't possible at this stage of the election.",
  stale:
    "Someone changed this election after you opened the page. Check it as it is now, then try again.",
  nominations_pending:
    "Nominations can't close yet: a nomination is still waiting for the nominee's answer. Record that they accepted, or withdraw it.",
  candidate_not_eligible:
    "Nominations can't close yet: an accepted candidate isn't in this election's list of voters. Withdraw that nomination first.",
  list_check_pending:
    "Nominations can't close yet: the list check isn't recorded. Print the list, have it checked and signed, and record it (D58).",
  not_ready:
    "Voting can't open yet. It needs the voting window, and with online voting the committee must enter the public key and confirm its fingerprint.",
  committee_member: "This member is on the election committee, so they can't be a candidate.",
  already_elected: "This member has already been elected in this round, so they can't stand again.",
  already_nominated: "This member is already nominated for this position.",
  fingerprint_mismatch:
    "That fingerprint doesn't match the key entered here. Compare them again, character by character. If they differ, don't go on: enter the key again.",
  totals_pending:
    "Every contested position's totals must be entered and confirmed before the election is tallied.",
  already_recorded: "A complaint about this election is already open.",
  rerun_same_day:
    "A re-run's voting can't open on the day it was created: set it to open from tomorrow, so the committee has time to make its key.",
  rerun_exists: "This tie already has its re-run. Open it from the position.",
};

/** Who signed a list check (D58, D62). */
export const SIGNER_ROLE_NAMES: Record<SignerRole, string> = {
  HBC_CHAIR: "The HBC's chairperson",
  ALL_HBC_CHAIR: "The chairperson for all HBCs (the HBC's chairperson is standing)",
  DEPARTMENT_LEADER: "The department's leader",
  PATRON_OR_MATRON: "The department's Patron or Matron (the leader is standing)",
  COMMITTEE_MEMBER: "An election committee member (the others are standing, or there is none)",
};

export const refusalMessage = (reason: ElectionRefusal): string =>
  REFUSAL_MESSAGES[reason] ?? "That couldn't be done. Try again.";

/** Who votes in an election, in words: its HBC or department, or the whole parish. */
export function scopeName(
  e: {
    scopeType: "HBC" | "DEPARTMENT" | "PARISH";
    hbcId: string | null;
    departmentId: string | null;
  },
  units: { hbcs: Map<string, string>; departments: Map<string, string> },
): string {
  if (e.scopeType === "HBC") return `${units.hbcs.get(e.hbcId ?? "") ?? "An HBC"} HBC`;
  if (e.scopeType === "DEPARTMENT")
    return units.departments.get(e.departmentId ?? "") ?? "A department";
  return "The whole parish (PCC)";
}

const WINDOW = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Nairobi",
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** A voting time as staff read it: stored in UTC, shown in Africa/Nairobi. */
export const formatTime = (at: Date): string => WINDOW.format(at);

/** A time for a `datetime-local` box, as the clock reads in Nairobi (UTC+3, no summer time). */
export function toLocalInput(at: Date | null): string {
  return at ? new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 16) : "";
}

/** A `datetime-local` value read as Nairobi time. Null when empty; undefined when not a time. */
export function fromLocalInput(value: string): Date | null | undefined {
  if (value === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined;
  const at = new Date(`${value}:00+03:00`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}
