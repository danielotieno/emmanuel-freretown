"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { getLogger } from "@/app/_lib/log";
import {
  checkIn,
  confirmOnlineTally,
  confirmPaperTally,
  enterOnlineTally,
  enterPaperTally,
  findVoters,
  recordKeyDestroyed,
  type ElectionRefusal,
  type Voter,
} from "@/modules/elections";
import { committeeMember } from "./actor";

/**
 * Election day for Election Committee Members (#35, D72): finding a voter, checking them in,
 * and entering and confirming paper totals. Search terms and names are posted and kept in the
 * page's memory, never in a URL or a log (rule 2). Each action checks the session and role
 * first, and the module again (rule 1).
 */

export interface CheckInState {
  /** What was typed, kept in the page's memory only. */
  query?: string;
  voters?: Voter[];
  total?: number;
  error?: string;
  /** What the officer should do next, after a check-in. */
  notice?: { tone: "ok" | "stop"; text: string };
}

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value.slice(0, 200) : "";
};

export async function findVotersAction(
  _previous: CheckInState,
  form: FormData,
): Promise<CheckInState> {
  const { actor } = await committeeMember();
  const query = text(form, "query");
  const result = await findVoters(await getDb(), actor, {
    electionId: text(form, "electionId"),
    query,
  });
  const log = await getLogger();
  if (!result.ok) {
    log.info("election.voter_search_refused", { reason: result.reason });
    return {
      query,
      error:
        result.reason === "invalid"
          ? "Type an FWO number, or at least 2 letters of a name."
          : result.reason === "wrong_status"
            ? "Voting isn't open for this election."
            : "This election can't be found.",
    };
  }
  log.info("election.voter_searched", { results: result.total });
  return { query, voters: result.voters, total: result.total };
}

const CHECK_IN_REFUSALS: Partial<Record<ElectionRefusal, string>> = {
  already_checked_in: "is already checked in for this election. Don't give another ballot.",
  already_voted_online:
    "has already voted online in this election, so gets no paper ballot. If they say they did not vote, tell the election committee.",
  cannot_vote:
    "can't vote: their member record is closed. If that is wrong, speak to the church office.",
  not_found: "isn't in this election's list of voters.",
  wrong_status: "can't be checked in: voting isn't open for this election.",
};

export async function checkInAction(previous: CheckInState, form: FormData): Promise<CheckInState> {
  const { actor } = await committeeMember();
  const memberId = text(form, "memberId");
  const result = await checkIn(await getDb(), actor, {
    electionId: text(form, "electionId"),
    memberId,
  });
  (await getLogger()).info("election.check_in", {
    outcome: result.ok ? "recorded" : result.reason,
  });
  // The name comes from the results already on the page: it is not read again or logged.
  const name = previous.voters?.find((v) => v.memberId === memberId)?.fullName ?? "This member";
  if (!result.ok) {
    return {
      ...previous,
      error: undefined,
      notice: {
        tone: "stop",
        text: `${name} ${CHECK_IN_REFUSALS[result.reason] ?? "couldn't be checked in. Try again."}`,
      },
    };
  }
  // The turnout figures at the top of the page count this check-in.
  refresh();
  return {
    ...previous,
    error: undefined,
    voters: previous.voters?.map((v) =>
      v.memberId === memberId
        ? { ...v, state: result.alreadyVotedOnline ? "voted_online_and_paper" : "checked_in" }
        : v,
    ),
    notice: {
      tone: "ok",
      text: result.alreadyVotedOnline
        ? `${name} has already voted online. This is a pilot, so give them a paper ballot too: it is recorded.`
        : `${name} is checked in. Give them a paper ballot.`,
    },
  };
}

export interface TotalsState {
  /** When the action ran: the form shows the message of whichever ran last. */
  at?: number;
  error?: string;
  done?: "saved" | "confirmed";
  /** What was typed, by field name, when a save is refused: the form shows it again. */
  typed?: Record<string, string>;
}

const TOTALS_REFUSALS: Partial<Record<ElectionRefusal, string>> = {
  invalid: "Enter a whole number, 0 or more, in every box.",
  incomplete: "The candidates have changed. Reload the page and enter the totals again.",
  confirmed: "These totals are already confirmed, so they can't change.",
  same_officer:
    "You entered these totals, so another committee member must confirm them (two officers).",
  nothing_entered: "No totals are entered for this position yet.",
  wrong_status: "Paper totals are entered after voting closes, and before the tally.",
  unopposed: "This position was unopposed, so it has no totals.",
  stale:
    "These totals changed after you opened the page. Check the figures shown now against the count, then confirm.",
};

/** A count as typed: digits only, up to six. Anything else is not a number. */
function count(form: FormData, name: string): number {
  const value = text(form, name).trim();
  return /^[0-9]{1,6}$/.test(value) ? Number(value) : Number.NaN;
}

/** The totals in a form: `votes.<candidate id>`, `abstentions` and `spoilt`. */
function totalsIn(form: FormData) {
  const votes: Record<string, number> = {};
  for (const key of form.keys()) {
    if (key.startsWith("votes.")) votes[key.slice("votes.".length)] = count(form, key);
  }
  return { votes, abstentions: count(form, "abstentions"), spoilt: count(form, "spoilt") };
}

export async function enterTotalsAction(
  _previous: TotalsState,
  form: FormData,
): Promise<TotalsState> {
  const { actor } = await committeeMember();
  const result = await enterPaperTally(await getDb(), actor, {
    electionId: text(form, "electionId"),
    positionId: text(form, "positionId"),
    totals: totalsIn(form),
  });
  (await getLogger()).info("election.paper_tally_entered", {
    outcome: result.ok ? "saved" : result.reason,
  });
  if (!result.ok) {
    const typed: Record<string, string> = {};
    for (const key of form.keys()) {
      if (key.startsWith("votes.") || key === "abstentions" || key === "spoilt") {
        typed[key] = text(form, key).slice(0, 6);
      }
    }
    return {
      at: Date.now(),
      error: TOTALS_REFUSALS[result.reason] ?? "The totals couldn't be saved. Try again.",
      typed,
    };
  }
  refresh();
  return { at: Date.now(), done: "saved" };
}

export async function confirmTotalsAction(
  _previous: TotalsState,
  form: FormData,
): Promise<TotalsState> {
  const { actor } = await committeeMember();
  const result = await confirmPaperTally(await getDb(), actor, {
    electionId: text(form, "electionId"),
    positionId: text(form, "positionId"),
    // The figures the page showed this officer, sent back with the button.
    seen: totalsIn(form),
  });
  (await getLogger()).info("election.paper_tally_confirmed", {
    outcome: result.ok ? "confirmed" : result.reason,
  });
  if (!result.ok) {
    // The totals were entered again meanwhile: show the figures as they stand now.
    if (result.reason === "stale") refresh();
    return {
      at: Date.now(),
      error: TOTALS_REFUSALS[result.reason] ?? "The totals couldn't be confirmed. Try again.",
    };
  }
  refresh();
  return { at: Date.now(), done: "confirmed" };
}

const ONLINE_REFUSALS: Partial<Record<ElectionRefusal, string>> = {
  ...TOTALS_REFUSALS,
  invalid: "Enter a whole number, 0 or more, in every box.",
  wrong_status:
    "Online totals are entered after the ballots are shuffled and before the tally; at a pilot, only after the paper result is declared.",
  stale:
    "These totals changed after you opened the page. Check the figures shown now against the tally sheet, then confirm.",
};

/** Online totals from the offline tally sheet (#36): `votes.<candidate id>` and `abstentions`. */
function onlineTotalsIn(form: FormData) {
  const { votes, abstentions } = totalsIn(form);
  return { votes, abstentions };
}

export async function enterOnlineTotalsAction(
  _previous: TotalsState,
  form: FormData,
): Promise<TotalsState> {
  const { actor } = await committeeMember();
  const result = await enterOnlineTally(await getDb(), actor, {
    electionId: text(form, "electionId"),
    positionId: text(form, "positionId"),
    totals: onlineTotalsIn(form),
  });
  (await getLogger()).info("election.online_tally_entered", {
    outcome: result.ok ? "saved" : result.reason,
  });
  if (!result.ok) {
    const typed: Record<string, string> = {};
    for (const key of form.keys()) {
      if (key.startsWith("votes.") || key === "abstentions") {
        typed[key] = text(form, key).slice(0, 6);
      }
    }
    return {
      at: Date.now(),
      error: ONLINE_REFUSALS[result.reason] ?? "The totals couldn't be saved. Try again.",
      typed,
    };
  }
  refresh();
  return { at: Date.now(), done: "saved" };
}

export async function confirmOnlineTotalsAction(
  _previous: TotalsState,
  form: FormData,
): Promise<TotalsState> {
  const { actor } = await committeeMember();
  const result = await confirmOnlineTally(await getDb(), actor, {
    electionId: text(form, "electionId"),
    positionId: text(form, "positionId"),
    seen: onlineTotalsIn(form),
  });
  (await getLogger()).info("election.online_tally_confirmed", {
    outcome: result.ok ? "confirmed" : result.reason,
  });
  if (!result.ok) {
    if (result.reason === "stale") refresh();
    return {
      at: Date.now(),
      error: ONLINE_REFUSALS[result.reason] ?? "The totals couldn't be confirmed. Try again.",
    };
  }
  refresh();
  return { at: Date.now(), done: "confirmed" };
}

/** Records that the keyholders destroyed the key (ADR 0004 §7, `election.destroy_key`). */
export async function keyDestroyedAction(form: FormData): Promise<void> {
  const { actor } = await committeeMember();
  const electionId = text(form, "electionId");
  const result = await recordKeyDestroyed(await getDb(), actor, { electionId });
  (await getLogger()).info("election.key_destroyed", {
    outcome: result.ok ? "recorded" : result.reason,
  });
  const page = UUID_TEXT.test(electionId) ? `/election-day/${electionId}/online` : "/election-day";
  redirect(`${page}?${result.ok ? "done=key" : `refused=${result.reason}`}`);
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
