import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { getDb } from "@/app/_lib/db";
import { requireStaff } from "@/app/_lib/staff";
import { ArrowIcon, CheckIcon, InfoIcon } from "@/components/icons";
import { staffNames } from "@/modules/access";
import { readTrail } from "@/modules/audit";
import {
  getPendingPhoneChange,
  isClosedStatus,
  nextStatuses,
  openMember,
} from "@/modules/membership";
import { listActiveDepartments, listActiveHbcs, unitNames } from "@/modules/organisation";
import { AuditTrail, pageBefore, staffIdsIn } from "../../_components/audit-entries";
import { messageFor } from "../../_components/message-for";
import { formatDateTime } from "../../review/format";
import { LANGUAGE_NAMES, REMOVED_NAME, STATUS_NAMES } from "../names";
import { MemberForms } from "./member-forms";
import { PhoneChangeDecision } from "./phone-change";
import { StaffShell } from "../../_components/staff-shell";

export const metadata: Metadata = { title: "Member · Staff" };

const DONE_MESSAGES: Record<string, string> = {
  details: "Details saved.",
  hbc: "Moved to the new HBC. The earlier HBC is kept in the history.",
  status: "Status changed.",
  phone_held:
    "Saved. The new mobile number waits for another Membership Administrator or a Super Administrator to approve it, because an election that counts this member is under way (D58). Until then the member keeps the old number.",
  phone_approved: "Phone change approved. The old number gets an SMS saying it was changed (D58).",
  phone_rejected: "Phone change rejected. The member keeps their number.",
  phone_withdrawn: "Phone change withdrawn. The member keeps their number.",
};

/**
 * One member record (FR-6, #22), for Membership Administrators and Super Administrators, with
 * its audit trail (FR-11, #24). Opening it is recorded as access to personal data (D31) by the
 * membership module, before anything is shown. A deceased or transferred-out member's record is
 * read-only. The forms only offer what the rules allow; the server actions check everything
 * again.
 */
export default async function MemberPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const { id } = await params;
  const db = await getDb();
  const record = await openMember(db, {
    memberId: id,
    actor: { type: "STAFF", userId: staff.userId },
    requestId: (await headers()).get("x-request-id") ?? undefined,
  });
  if (!record) notFound();
  const search = await searchParams;
  const trailBefore = pageBefore(search.trail);
  const done = messageFor(DONE_MESSAGES, search.done);

  const [units, hbcs, departments, trail, pending] = await Promise.all([
    unitNames(db),
    listActiveHbcs(db),
    listActiveDepartments(db),
    readTrail(db, { entityType: "member", entityId: record.id }, { before: trailBefore }),
    getPendingPhoneChange(db, record.id),
  ]);
  const names = {
    ...units,
    staff: await staffNames(db, [
      ...staffIdsIn(trail.entries),
      ...(pending ? [pending.requestedByUserId] : []),
    ]),
  };
  const hbcName = (hbcId: string) => units.hbcs.get(hbcId) ?? "An HBC";
  const closed = isClosedStatus(record.status);
  // Departments the member already belongs to stay offered, even if deactivated since.
  const offered = [
    ...departments,
    ...record.departments
      .filter((d) => !departments.some((a) => a.id === d.departmentId))
      .map((d) => ({ id: d.departmentId, name: units.departments.get(d.departmentId) ?? "" })),
  ];

  return (
    <StaffShell staff={staff} current="members" width="prose">
      <Link
        href="/members"
        className="inline-flex min-h-11 items-center gap-2 text-small text-ink-muted hover:text-ink"
      >
        <ArrowIcon className="rotate-180" />
        Members
      </Link>
      <h1 className="mt-4 text-title">{record.fullName ?? REMOVED_NAME}</h1>
      <p className="mt-2 text-ink-muted">
        FWO <span className="tabular-nums">{record.fwoNumber}</span> · {STATUS_NAMES[record.status]}
      </p>

      {done && (
        <p role="status" className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <CheckIcon size="size-5" />
          <span>{done}</span>
        </p>
      )}
      {closed && (
        <p className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <InfoIcon className="mt-1 text-brand" />
          <span>
            This record is closed: the member is {STATUS_NAMES[record.status].toLowerCase()}. It can
            be viewed but not changed, and their mobile number is free for another member (D20).{" "}
            {record.personalDataRedactedAt
              ? `Their name, mobile number and departments were removed on ${formatDateTime(record.personalDataRedactedAt)}, one year after the change (D45). The FWO number is kept so it is never issued again.`
              : "Their name, mobile number and departments are removed one year after the change (D45)."}
          </span>
        </p>
      )}

      {pending && (
        <section
          aria-labelledby="phone-change-heading"
          className="in-card mt-8 rounded-2xl border border-line bg-paper p-5 sm:p-6"
        >
          <h2 id="phone-change-heading" className="text-subtitle">
            A phone change waits for approval
          </h2>
          <p className="mt-2 text-ink-muted">
            An election that counts this member is under way, so a second staff user approves any
            change of their mobile number (D58). Approving it texts the old number.
          </p>
          <dl className="mt-4 grid gap-2 sm:grid-cols-3">
            <dt className="text-ink-muted">New number</dt>
            <dd className="sm:col-span-2">
              {pending.phoneE164 ? (
                <span className="tabular-nums">{pending.phoneE164}</span>
              ) : (
                "No personal phone"
              )}
            </dd>
            <dt className="text-ink-muted">Asked for by</dt>
            <dd className="sm:col-span-2">
              {names.staff.get(pending.requestedByUserId) ?? "A staff member"},{" "}
              {formatDateTime(pending.requestedAt)}
            </dd>
            <dt className="text-ink-muted">Reason</dt>
            <dd className="sm:col-span-2">{pending.reason}</dd>
          </dl>
          {!closed && (
            <PhoneChangeDecision
              memberId={record.id}
              phoneChangeId={pending.id}
              mine={pending.requestedByUserId === staff.userId}
            />
          )}
        </section>
      )}

      <section aria-labelledby="details-heading" className="mt-8">
        <h2 id="details-heading" className="text-subtitle">
          Record
        </h2>
        <dl className="in-card mt-3 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper text-card">
          <Row term="Full name">{record.fullName ?? "Removed (D45)"}</Row>
          <Row term="FWO number">
            <span className="tabular-nums">{record.fwoNumber}</span>
          </Row>
          <Row term="Mobile number">
            {record.phoneE164 ? (
              <span className="tabular-nums">{record.phoneE164}</span>
            ) : record.personalDataRedactedAt ? (
              "Removed (D45)"
            ) : (
              "No personal phone"
            )}
          </Row>
          <Row term="SMS language">{LANGUAGE_NAMES[record.language]}</Row>
          <Row term="HBC">{hbcName(record.hbcId)}</Row>
          <Row term="Departments">
            {record.departments.length
              ? record.departments
                  .map(
                    (d) =>
                      `${units.departments.get(d.departmentId) ?? "A department"}${d.state === "DECLARED" ? " (declared)" : ""}`,
                  )
                  .join(", ")
              : record.personalDataRedactedAt
                ? "Removed (D45)"
                : "None"}
          </Row>
          <Row term="Status">
            {STATUS_NAMES[record.status]}
            {record.statusReason && (
              <span className="mt-1 block text-ink-muted">Reason: {record.statusReason}</span>
            )}
          </Row>
          <Row term="In the registry since">
            {formatDateTime(record.createdAt)}
            <span className="mt-1 block text-ink-muted">
              {record.importedAt
                ? "Imported from the parish list (D47)"
                : "Approved from a registration"}
            </span>
          </Row>
        </dl>
      </section>

      <section aria-labelledby="history-heading" className="mt-8">
        <h2 id="history-heading" className="text-subtitle">
          HBC history
        </h2>
        <ol className="in-card mt-3 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper text-card">
          {record.hbcHistory.map((p) => (
            <li
              key={p.validFrom.toISOString()}
              className="grid gap-1 px-5 py-3 sm:grid-cols-3 sm:gap-4"
            >
              <span>{hbcName(p.hbcId)}</span>
              <span className="text-ink-muted sm:col-span-2">
                From {formatDateTime(p.validFrom)}
                {p.validTo ? ` to ${formatDateTime(p.validTo)}` : " · current"}
              </span>
            </li>
          ))}
        </ol>
      </section>

      {!closed && (
        <MemberForms
          memberId={record.id}
          version={record.version}
          current={{
            fullName: record.fullName ?? "",
            noPersonalPhone: record.phoneE164 === null,
            phone: record.phoneE164 ?? "",
            language: record.language,
            departmentIds: record.departments.map((d) => d.departmentId),
            hbcId: record.hbcId,
          }}
          statuses={nextStatuses(record.status).map((s) => ({ value: s, name: STATUS_NAMES[s] }))}
          hbcs={hbcs.filter((h) => h.id !== record.hbcId)}
          departments={offered}
        />
      )}

      <AuditTrail trail={trail} names={names} path={`/members/${record.id}`} before={trailBefore} />
    </StaffShell>
  );
}

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 px-5 py-3 sm:grid-cols-3 sm:gap-4">
      <dt className="text-ink-muted">{term}</dt>
      <dd className="sm:col-span-2">{children}</dd>
    </div>
  );
}
