import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { getDb } from "@/app/_lib/db";
import { ArrowIcon, InfoIcon } from "@/components/icons";
import { staffNames } from "@/modules/access";
import { getIntegrityReport, type PerStaff } from "@/modules/elections";
import { unitNames } from "@/modules/organisation";
import { formatDateTime } from "../../../review/format";
import { StaffShell } from "../../../_components/staff-shell";
import { electionsStaff } from "../../actor";
import { refusalMessage, scopeName } from "../../messages";

export const metadata: Metadata = { title: "Integrity report · Staff" };

/**
 * The integrity report for one election (#139, D58), for the committee before voting opens:
 * what changed in the register for this HBC, department or the parish from 30 days before
 * nominations opened until the freeze; for a re-run, from its original's freeze (D77). Counts only, never a member's name; staff users by name.
 * Election Committee Members only (D62).
 */
export default async function IntegrityPage({ params }: { params: Promise<{ id: string }> }) {
  const { staff, actor } = await electionsStaff();
  const { id } = await params;
  const db = await getDb();
  const [result, units] = await Promise.all([getIntegrityReport(db, actor, id), unitNames(db)]);
  const back = (
    <Link
      href={`/elections/${encodeURIComponent(id)}`}
      prefetch={false}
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
        <h1 className="mt-4 text-title">Integrity report</h1>
        <p className="in-card mt-6 rounded-2xl border border-line bg-paper p-5">
          {result.reason === "forbidden"
            ? "Only Election Committee Members see the integrity report (D62)."
            : result.reason === "wrong_status"
              ? "The report covers the 30 days before nominations opened until the list of voters is fixed: it exists once nominations open, until the election's records are removed (D51)."
              : refusalMessage(result.reason)}
        </p>
      </StaffShell>
    );
  }
  const r = result.report;
  const names = await staffNames(db, [
    ...r.approvalsByStaff.map((s) => s.userId),
    ...(r.departments?.confirmationsByCommitteeMember.map((s) => s.userId) ?? []),
  ]);
  const unit = scopeName(r.election, units);

  return (
    <StaffShell staff={staff} current="elections" width="prose">
      {back}
      <h1 className="mt-4 text-title">Integrity report: {unit}</h1>
      <p className="mt-2 text-ink-muted">
        {r.election.title}. From {formatDateTime(r.from)},{" "}
        {r.election.kind === "RERUN"
          ? "when the original election's list of voters was fixed: this re-run votes on that list,"
          : "30 days before nominations opened,"}{" "}
        to {r.frozen ? `${formatDateTime(r.until)}, when the list of voters was fixed` : "now"}.
      </p>
      {!r.frozen && (
        <p className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <InfoIcon className="mt-1 text-brand" />
          <span>
            Nominations are still open, so the report runs to now. Read it again after they close,
            before voting opens.
          </span>
        </p>
      )}
      <p className="mt-6 text-ink-muted">
        Counts for members of {unit} at any time in this period. Look for anything unusual: many
        approvals by one person, a rush of transfers in, or phone changes just before the election.
      </p>

      <Section title="Members added">
        <Count label="Registrations approved">{r.approvals}</Count>
        <Count label="Imported from the parish list (D47)">{r.imports}</Count>
      </Section>
      <PerStaffList
        title="Approvals by staff member"
        empty="No registrations approved in this period."
        rows={r.approvalsByStaff}
        names={names}
      />

      {r.hbcTransfers && (
        <Section title="HBC transfers">
          <Count label={r.hbcTransfers.outOf === null ? "Transfers" : "Into this HBC"}>
            {r.hbcTransfers.into}
          </Count>
          {r.hbcTransfers.outOf !== null && (
            <Count label="Out of this HBC">{r.hbcTransfers.outOf}</Count>
          )}
        </Section>
      )}

      {r.departments && (
        <>
          <Section title="Department rosters">
            <Count label="Declared">{r.departments.declared}</Count>
            <Count label="Ended">{r.departments.ended}</Count>
            <Count label="Confirmed (E4, D62)">{r.departments.confirmed}</Count>
          </Section>
          <PerStaffList
            title="Confirmations by committee member"
            empty="No memberships confirmed in this period."
            rows={r.departments.confirmationsByCommitteeMember}
            names={names}
          />
        </>
      )}

      <Section title="Phone changes">
        <Count label="Changed">{r.phoneChanges.applied}</Count>
        <Count label="Held for approval (D58)">{r.phoneChanges.requested}</Count>
        <Count label="Approved">{r.phoneChanges.approved}</Count>
        <Count label="Rejected">{r.phoneChanges.rejected}</Count>
        <Count label="Withdrawn">{r.phoneChanges.withdrawn}</Count>
        <Count label="Still waiting">{r.phoneChanges.pending}</Count>
      </Section>
    </StaffShell>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="text-subtitle">{title}</h2>
      <dl className="in-card mt-3 grid grid-cols-2 divide-line overflow-hidden rounded-2xl border border-line bg-paper sm:grid-cols-3">
        {children}
      </dl>
    </section>
  );
}

function Count({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="px-4 py-4 sm:px-5">
      <dt className="text-small text-ink-muted">{label}</dt>
      <dd className="text-subtitle tabular-nums">{children}</dd>
    </div>
  );
}

function PerStaffList(props: {
  title: string;
  empty: string;
  rows: PerStaff[];
  names: Map<string, string>;
}) {
  return (
    <section className="mt-6">
      <h3 className="text-ink">{props.title}</h3>
      {props.rows.length === 0 ? (
        <p className="mt-2 text-ink-muted">{props.empty}</p>
      ) : (
        <ul className="in-card mt-2 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper">
          {props.rows.map((row) => (
            <li key={row.userId} className="flex justify-between gap-4 px-5 py-3">
              <span>{props.names.get(row.userId) ?? "A former staff member"}</span>
              <span className="tabular-nums">{row.count}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
