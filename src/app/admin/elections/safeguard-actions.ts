"use server";

import { redirect } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { getLogger } from "@/app/_lib/log";
import { recordListCheck, type ListCheckField } from "@/modules/elections";
import { electionsStaff } from "./actor";
import { refusalMessage } from "./messages";

/**
 * The election safeguards the committee records (#139, D58, D62). Each action checks the session
 * and role first; the elections module then allows the work to Election Committee Members only
 * (rule 1). Names are posted, never put in a URL or a log (rule 2).
 */

export interface ListCheckState {
  at?: number;
  error?: string;
  /** Messages by field. */
  errors?: Partial<Record<ListCheckField, string>>;
  /** What was entered, shown again after a refusal. */
  typed?: {
    listCode: string;
    signerName: string;
    signerRole: string;
    signedOn: string;
    removed: string[];
    belongs: string[];
  };
}

const FIELD_MESSAGES: Record<ListCheckField, string> = {
  listCode:
    "The code on the signed sheet must match the list code on this page. If it doesn't, the list changed after it was printed: print it again and have it checked and signed again.",
  signerName: "Enter the name of the person who signed, 2 to 120 characters.",
  signerRole: "Choose who signed the list.",
  signedOn: "Enter the date on the signed list: from the day nominations opened to today.",
  removed: "The list changed since this page was opened. Open it again and tick the names again.",
  belongs:
    "The list changed since this page was opened. Open it again, print it again if a name was added or taken off, and tick the names again.",
  confirm: "Tick to confirm this matches the signed list. The record can't be changed after.",
};

const text = (form: FormData, name: string, max = 200) => {
  const value = form.get(name);
  return typeof value === "string" ? value.slice(0, max) : "";
};

/** Member ids posted under one name: at most 5,000, each cut to an id's length. */
const ids = (form: FormData, name: string) =>
  form
    .getAll(name)
    .filter((v): v is string => typeof v === "string")
    .slice(0, 5000)
    .map((v) => v.slice(0, 40));

/**
 * Records an HBC's or department's list check (D58, D62), once, from the signed paper list; for
 * a department, with its roster confirmations (#171).
 */
export async function recordListCheckAction(
  _previous: ListCheckState,
  form: FormData,
): Promise<ListCheckState> {
  const { actor } = await electionsStaff();
  const electionId = text(form, "electionId", 40);
  const typed = {
    listCode: text(form, "listCode", 20),
    signerName: text(form, "signerName", 200),
    signerRole: text(form, "signerRole", 40),
    signedOn: text(form, "signedOn", 20),
    removed: ids(form, "removed"),
    belongs: ids(form, "belongs"),
  };
  const result = await recordListCheck(await getDb(), actor, {
    electionId,
    signerName: typed.signerName,
    signerRole: typed.signerRole,
    signedOn: typed.signedOn,
    listCode: typed.listCode,
    removeMemberIds: typed.removed,
    belongMemberIds: typed.belongs,
    listedMemberIds: ids(form, "listed"),
    confirm: form.get("confirm") === "on",
  });
  (await getLogger()).info("election.record_list_check", {
    outcome: result.ok ? "recorded" : result.reason,
    removed: result.ok ? result.removed : undefined,
    confirmed: result.ok ? result.confirmed : undefined,
  });
  if (!result.ok) {
    if ("fields" in result) {
      return {
        at: Date.now(),
        error: "Some answers need attention.",
        errors: Object.fromEntries(result.fields.map((f) => [f, FIELD_MESSAGES[f]])),
        typed,
      };
    }
    const error =
      result.reason === "already_recorded"
        ? "The list check is already recorded: it can't be recorded twice. Reload the page to see it."
        : result.reason === "forbidden"
          ? "Only Election Committee Members record a list check (D62)."
          : refusalMessage(result.reason);
    return { at: Date.now(), error, typed };
  }
  redirect(`/elections/${encodeURIComponent(electionId)}/list?done=recorded`);
}
