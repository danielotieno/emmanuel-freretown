import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDb } from "@/app/_lib/db";
import { ArrowIcon, CheckIcon, InfoIcon } from "@/components/icons";
import { staffNames } from "@/modules/access";
import { getElectionList, nairobiDay, SIGNER_ROLES } from "@/modules/elections";
import { unitNames } from "@/modules/organisation";
import { formatDateTime } from "../../../review/format";
import { messageFor } from "../../../_components/message-for";
import { StaffShell } from "../../../_components/staff-shell";
import { electionsStaff } from "../../actor";
import { refusalMessage, scopeName, SIGNER_ROLE_NAMES, STATUS_NAMES } from "../../messages";
import { ListCheckForm } from "./list-check-form";

export const metadata: Metadata = { title: "List check · Staff" };

const DONE: Record<string, string> = {
  recorded: "List check recorded. Anyone marked as not belonging is out of the list of voters.",
};
const DONE_ROSTER: Record<string, string> = {
  recorded:
    "List check recorded. Those marked as belonging are confirmed members of the department, and only they are in the list of voters.",
};

/**
 * An HBC's or department's list of names for the list check (#139, D58, D62): printed by an
 * Election Committee Member and taken to the HBC's chairperson, who marks anyone who doesn't
 * belong, or to the department's leader, who marks who belongs (the roster confirmation, #171);
 * they sign it, and the committee member then records the signed sheet here. Names only, never
 * a phone or FWO number. Opening this page is audited as a print by the elections module, before
 * the names are shown. The URL carries the election's id only.
 */
export default async function ListPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { staff, actor } = await electionsStaff();
  const { id } = await params;
  const db = await getDb();
  const [result, units] = await Promise.all([getElectionList(db, actor, id), unitNames(db)]);
  const back = (
    <Link
      href={`/elections/${encodeURIComponent(id)}`}
      prefetch={false}
      data-print="hide"
      className="inline-flex min-h-11 items-center gap-2 text-small text-ink-muted hover:text-ink"
    >
      <ArrowIcon className="rotate-180" />
      The election
    </Link>
  );
  if (!result.ok) {
    if (result.reason === "not_found") notFound();
    return (
      <StaffShell staff={staff} current="elections" width="prose">
        {back}
        <h1 className="mt-4 text-title">List check</h1>
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          {result.reason === "forbidden"
            ? "Only Election Committee Members print the lists and record their checks (D62)."
            : result.reason === "wrong_status"
              ? "A parish election has no list check: only HBC and department elections do (D58)."
              : refusalMessage(result.reason)}
        </p>
      </StaffShell>
    );
  }
  const { election: e, rows, code, check } = result.list;
  const roster = e.scopeType === "DEPARTMENT";
  const done = messageFor(roster ? DONE_ROSTER : DONE, (await searchParams).done);
  const unit = scopeName(e, units);
  const recorder = check ? await staffNames(db, [check.recordedByUserId]) : new Map();
  const roles = SIGNER_ROLES[e.scopeType as "HBC" | "DEPARTMENT"];

  return (
    <StaffShell staff={staff} current="elections" width="prose">
      {back}
      <h1 className="mt-4 text-title">
        {roster ? "Roster and list check" : "List check"}: {unit}
      </h1>
      <p className="mt-2 text-ink-muted">
        {e.title} · {STATUS_NAMES[e.status]}
      </p>

      {done && (
        <p role="status" data-print="hide" className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <CheckIcon size="size-5" />
          <span>{done}</span>
        </p>
      )}

      {check && (
        <section aria-labelledby="check-heading" className="mt-8" data-print="hide">
          <h2 id="check-heading" className="text-subtitle">
            Recorded
          </h2>
          <dl className="in-card mt-3 grid gap-2 rounded-2xl border border-line bg-paper p-5 sm:grid-cols-3">
            <dt className="text-ink-muted">Signed by</dt>
            <dd className="sm:col-span-2">
              <span className="block">{check.signerName}</span>
              <span className="mt-1 block text-ink-muted">
                {SIGNER_ROLE_NAMES[check.signerRole]}
              </span>
            </dd>
            <dt className="text-ink-muted">Date signed</dt>
            <dd className="sm:col-span-2 tabular-nums">{check.signedOn}</dd>
            <dt className="text-ink-muted">Recorded by</dt>
            <dd className="sm:col-span-2">
              {recorder.get(check.recordedByUserId) ?? "A committee member"},{" "}
              {formatDateTime(check.recordedAt)}
            </dd>
            {check.confirmed !== null && (
              <>
                <dt className="text-ink-muted">Confirmed on this list</dt>
                <dd className="sm:col-span-2 tabular-nums">
                  {check.confirmed === 1 ? "1 member" : `${check.confirmed} members`}
                </dd>
              </>
            )}
            <dt className="text-ink-muted">
              {roster ? "Confirmed before, not marked as belonging" : "Marked as not belonging"}
            </dt>
            <dd className="sm:col-span-2">
              {check.removed.length
                ? check.removed.map((r) => r.name ?? "A removed name").join(", ")
                : "No one"}
            </dd>
          </dl>
        </section>
      )}

      {rows === null ? (
        <p className="in-card mt-8 flex gap-3 rounded-2xl border border-line bg-paper p-5">
          <InfoIcon className="mt-1 text-brand" />
          <span>
            {e.status === "DRAFT"
              ? "The list exists once nominations open: it counts who was in the HBC or department at that moment (D54)."
              : "Nominations are closed, so the list of voters is fixed and the list check is over."}
          </span>
        </p>
      ) : (
        <ListCheckForm
          electionId={e.id}
          roster={roster}
          recorded={check !== null}
          rows={rows}
          code={code ?? ""}
          roles={roles.map((r) => ({ value: r, name: SIGNER_ROLE_NAMES[r] }))}
          heading={`${unit}: ${e.title}`}
          printedOn={nairobiDay(new Date())}
          openedOn={e.nominationsOpenedAt ? nairobiDay(e.nominationsOpenedAt) : undefined}
        />
      )}
    </StaffShell>
  );
}
