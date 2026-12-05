"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { getLogger } from "@/app/_lib/log";
import {
  acceptCandidacy,
  advanceElection,
  confirmKeyFingerprint,
  createElection,
  createRerun,
  createRound,
  ELECTION_STATUSES,
  findMembers,
  mayDo,
  nominate,
  openComplaint,
  readPublicKey,
  setPublicKey,
  settleComplaint,
  updateElection,
  withdrawCandidacy,
  type ElectionActor,
  type ElectionScope,
  type ElectionStatus,
  type MemberChoice,
} from "@/modules/elections";
import { electionsStaff } from "./actor";
import { fromLocalInput, refusalMessage } from "./messages";

/**
 * Elections administration for Election Committee Members and Super Administrators (#204).
 * Each action checks the session and role first, and the elections module again for the work
 * itself: the key is the committee's alone (rule 1, ADR 0004 §5). Search terms and names are
 * posted and kept in the page's memory, never in a URL or a log (rule 2); URLs carry ids and
 * codes only.
 */

export interface FormState {
  /** When the action ran, so a form shows a fresh message each time. */
  at?: number;
  error?: string;
  done?: string;
  /** What was typed, by field name, shown again after a refusal. */
  typed?: Record<string, string>;
}

const text = (form: FormData, name: string, max = 200) => {
  const value = form.get(name);
  return typeof value === "string" ? value.slice(0, max) : "";
};

const page = (electionId: string) => `/elections/${encodeURIComponent(electionId)}`;

export async function createRoundAction(_previous: FormState, form: FormData): Promise<FormState> {
  const { actor } = await electionsStaff();
  const title = text(form, "title");
  const result = await createRound(await getDb(), actor, { title });
  (await getLogger()).info("election_round.create", {
    outcome: result.ok ? "created" : result.reason,
  });
  if (!result.ok) {
    return {
      at: Date.now(),
      typed: { title },
      error:
        result.reason === "invalid"
          ? "Give the round a name of 2 to 120 characters."
          : refusalMessage(result.reason),
    };
  }
  redirect("/elections?done=round");
}

/** "PARISH", "HBC:<id>" or "DEPARTMENT:<id>", as the form's one list of who votes sends it. */
function scopeOf(value: string): ElectionScope | null {
  if (value === "PARISH") return { type: "PARISH" };
  const [type, id] = value.split(":");
  if (type === "HBC" && id) return { type, hbcId: id };
  if (type === "DEPARTMENT" && id) return { type, departmentId: id };
  return null;
}

export async function createElectionAction(
  _previous: FormState,
  form: FormData,
): Promise<FormState> {
  const { actor } = await electionsStaff();
  const typed = {
    title: text(form, "title"),
    scope: text(form, "scope", 60),
    round: text(form, "round", 60),
  };
  const scope = scopeOf(typed.scope);
  if (!scope) return { at: Date.now(), typed, error: "Choose who votes in this election." };
  const result = await createElection(await getDb(), actor, {
    title: typed.title,
    scope,
    // A pilot belongs to no round (D56).
    roundId: typed.round === "pilot" ? null : typed.round,
  });
  (await getLogger()).info("election.create", { outcome: result.ok ? "created" : result.reason });
  if (!result.ok) {
    return {
      at: Date.now(),
      typed,
      error:
        result.reason === "invalid"
          ? "Give the election a title of 2 to 120 characters."
          : result.reason === "not_found"
            ? "Choose a round, or a pilot, and who votes."
            : refusalMessage(result.reason),
    };
  }
  redirect(`${page(result.electionId)}?done=created`);
}

export async function updateDetailsAction(
  _previous: FormState,
  form: FormData,
): Promise<FormState> {
  const { actor } = await electionsStaff();
  const typed = {
    title: text(form, "title"),
    votingOpensAt: text(form, "votingOpensAt", 20),
    votingClosesAt: text(form, "votingClosesAt", 20),
    onlineVoting: form.get("onlineVoting") === "on" ? "on" : "",
  };
  const opens = fromLocalInput(typed.votingOpensAt);
  const closes = fromLocalInput(typed.votingClosesAt);
  if (opens === undefined || closes === undefined) {
    return { at: Date.now(), typed, error: "Enter each time as a date and a time." };
  }
  const result = await updateElection(await getDb(), actor, {
    electionId: text(form, "electionId", 40),
    version: Number(text(form, "version", 10)),
    details: {
      title: typed.title,
      onlineVoting: typed.onlineVoting === "on",
      votingOpensAt: opens,
      votingClosesAt: closes,
    },
  });
  (await getLogger()).info("election.update", { outcome: result.ok ? "saved" : result.reason });
  if (!result.ok) {
    // Changed meanwhile: show the election as it stands now, not what was typed, so a second
    // save can't put back what the other person changed.
    if (result.reason === "stale") {
      refresh();
      return { at: Date.now(), error: refusalMessage("stale") };
    }
    return {
      at: Date.now(),
      typed,
      error:
        result.reason === "invalid"
          ? "The title must be 2 to 120 characters, and voting must close after it opens."
          : result.reason === "not_ready"
            ? "Voting must close after it opens."
            : refusalMessage(result.reason),
    };
  }
  refresh();
  return { at: Date.now(), done: "Saved." };
}

/** One step of the lifecycle. Back to the election's page with what happened: codes only. */
export async function advanceAction(form: FormData): Promise<void> {
  const { actor } = await electionsStaff();
  const electionId = text(form, "electionId", 40);
  const to = text(form, "to", 30);
  if (!(ELECTION_STATUSES as readonly string[]).includes(to)) redirect(page(electionId));
  const result = await advanceElection(await getDb(), actor, {
    electionId,
    version: Number(text(form, "version", 10)),
    to: to as ElectionStatus,
  });
  (await getLogger()).info("election.advance", { to, outcome: result.ok ? "done" : result.reason });
  redirect(`${page(electionId)}?${result.ok ? `done=${to}` : `refused=${result.reason}`}`);
}

async function candidacy(
  actor: ElectionActor,
  form: FormData,
  change: "accepted" | "withdrawn",
): Promise<never> {
  const electionId = text(form, "electionId", 40);
  const candidateId = text(form, "candidateId", 40);
  const db = await getDb();
  const result =
    change === "accepted"
      ? await acceptCandidacy(db, actor, candidateId)
      : await withdrawCandidacy(db, actor, candidateId);
  (await getLogger()).info("candidate.change", {
    change,
    outcome: result.ok ? "done" : result.reason,
  });
  redirect(`${page(electionId)}?${result.ok ? `done=${change}` : `refused=${result.reason}`}`);
}

export async function acceptAction(form: FormData): Promise<void> {
  const { actor } = await electionsStaff();
  await candidacy(actor, form, "accepted");
}

export async function withdrawAction(form: FormData): Promise<void> {
  const { actor } = await electionsStaff();
  await candidacy(actor, form, "withdrawn");
}

/**
 * Records that a complaint about the election's result is open, or that the open one is settled
 * (D53, D74): the removal after the result waits while one is open. Ids and codes only.
 */
export async function complaintAction(form: FormData): Promise<void> {
  const { actor } = await electionsStaff();
  const electionId = text(form, "electionId", 40);
  const complaintId = text(form, "complaintId", 40);
  const db = await getDb();
  const settling = complaintId !== "";
  const result = settling
    ? await settleComplaint(db, actor, { electionId, complaintId })
    : await openComplaint(db, actor, { electionId });
  const done = settling ? "complaint_settled" : "complaint_open";
  (await getLogger()).info("election.complaint", {
    change: done,
    outcome: result.ok ? "done" : result.reason,
  });
  redirect(`${page(electionId)}?${result.ok ? `done=${done}` : `refused=${result.reason}`}`);
}

/**
 * Creates the re-run for a tied position of a declared official election (E3, D77), then opens
 * it. The elections module checks the role, the status and the tie again. Ids and codes only.
 */
export async function rerunAction(form: FormData): Promise<void> {
  const { actor } = await electionsStaff();
  const electionId = text(form, "electionId", 40);
  const result = await createRerun(await getDb(), actor, {
    electionId,
    positionId: text(form, "positionId", 40),
  });
  (await getLogger()).info("election.create_rerun", {
    outcome: result.ok ? "created" : result.reason,
  });
  redirect(
    result.ok
      ? `${page(result.electionId)}?done=rerun`
      : `${page(electionId)}?refused=${result.reason}`,
  );
}

export interface MemberSearchState {
  members?: MemberChoice[];
  total?: number;
  error?: string;
}

/**
 * Finds members for a picker: the candidate, nominator and seconder of a nomination, or a new
 * committee member's own record. Called with the terms, never through a URL.
 */
export async function findMembersAction(query: string): Promise<MemberSearchState> {
  const { actor } = await electionsStaff();
  const result = await findMembers(await getDb(), actor, {
    query: typeof query === "string" ? query.slice(0, 200) : "",
  });
  const log = await getLogger();
  if (!result.ok) {
    log.info("election.member_search_refused", { reason: result.reason });
    return {
      error:
        result.reason === "invalid"
          ? "Type an FWO number, or at least 2 letters of a name."
          : refusalMessage(result.reason),
    };
  }
  log.info("election.member_searched", { results: result.total });
  return { members: result.members, total: result.total };
}

export async function nominateAction(_previous: FormState, form: FormData): Promise<FormState> {
  const { actor } = await electionsStaff();
  const electionId = text(form, "electionId", 40);
  const ids = {
    memberId: text(form, "memberId", 40),
    nominatedByMemberId: text(form, "nominatedByMemberId", 40),
    secondedByMemberId: text(form, "secondedByMemberId", 40),
  };
  if (!ids.memberId || !ids.nominatedByMemberId || !ids.secondedByMemberId) {
    return { at: Date.now(), error: "Choose the candidate, the nominator and the seconder." };
  }
  const result = await nominate(await getDb(), actor, {
    positionId: text(form, "positionId", 40),
    ...ids,
    source: form.get("source") === "FLOOR" ? "FLOOR" : "PRE",
    accepted: form.get("accepted") === "on",
  });
  (await getLogger()).info("candidate.nominate", {
    outcome: result.ok ? "entered" : result.reason,
  });
  if (!result.ok) {
    return {
      at: Date.now(),
      error:
        result.reason === "already_standing"
          ? // D56: the election's and position's titles, never a person's name.
            `This member already stands for ${result.position} in ${result.election}. A member stands for one position in a round.`
          : result.reason === "wrong_status"
            ? "Nominations aren't open for this election."
            : refusalMessage(result.reason),
    };
  }
  redirect(`${page(electionId)}?done=nominated`);
}

export async function setKeyAction(_previous: FormState, form: FormData): Promise<FormState> {
  const { actor } = await electionsStaff();
  // The key is the committee's alone (ADR 0004 §5): nobody else learns even that it was malformed.
  if (!mayDo(actor.grants, "keysAndBallots")) {
    return { at: Date.now(), error: refusalMessage("forbidden") };
  }
  const publicKey = readPublicKey(text(form, "publicKey", 400));
  if (!publicKey) {
    return {
      at: Date.now(),
      error:
        "That isn't a public key from the ballot-keys tool. Copy the whole key and paste it again.",
    };
  }
  const result = await setPublicKey(await getDb(), actor, {
    electionId: text(form, "electionId", 40),
    version: Number(text(form, "version", 10)),
    publicKey,
  });
  (await getLogger()).info("election.set_public_key", {
    outcome: result.ok ? "entered" : result.reason,
  });
  if (!result.ok) {
    if (result.reason === "stale") refresh();
    return {
      at: Date.now(),
      error:
        result.reason === "wrong_status"
          ? "The key is entered while nominations are closed, before voting opens."
          : refusalMessage(result.reason),
    };
  }
  refresh();
  return { at: Date.now(), done: "Key entered." };
}

export async function confirmKeyAction(_previous: FormState, form: FormData): Promise<FormState> {
  const { actor } = await electionsStaff();
  const result = await confirmKeyFingerprint(await getDb(), actor, {
    electionId: text(form, "electionId", 40),
    fingerprint: text(form, "fingerprint", 80),
  });
  (await getLogger()).info("election.confirm_key_fingerprint", {
    outcome: result.ok ? "confirmed" : result.reason,
  });
  if (!result.ok) {
    return {
      at: Date.now(),
      error:
        result.reason === "invalid"
          ? "Type all 32 characters of the fingerprint, as the keyholders read them out."
          : result.reason === "wrong_status"
            ? "There is no key to confirm at this stage of the election."
            : refusalMessage(result.reason),
    };
  }
  refresh();
  return { at: Date.now(), done: "Fingerprint confirmed and recorded." };
}
