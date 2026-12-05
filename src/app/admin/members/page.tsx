import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { getDb } from "@/app/_lib/db";
import { requireStaff } from "@/app/_lib/staff";
import { ChevronIcon } from "@/components/icons";
import { staffNames } from "@/modules/access";
import {
  listMembers,
  listPendingPhoneChanges,
  MEMBER_STATUSES,
  type MemberListFilters,
  type MemberStatus,
} from "@/modules/membership";
import { listActiveDepartments, listActiveHbcs, unitNames } from "@/modules/organisation";
import { formatDateTime } from "../review/format";
import { MemberList } from "./member-list";
import { REMOVED_NAME, STATUS_NAMES } from "./names";
import { SearchForm } from "./search-form";
import { StaffShell } from "../_components/staff-shell";

export const metadata: Metadata = { title: "Members · Staff" };

type Search = Record<string, string | string[] | undefined>;

function one(search: Search, name: string): string | undefined {
  const value = search[name];
  return typeof value === "string" && value ? value.slice(0, 64) : undefined;
}

/** The filters from the URL: unit ids and a status, never personal data (rule 2). */
function filtersOf(search: Search): MemberListFilters {
  const status = one(search, "status");
  return {
    hbcId: one(search, "hbc"),
    departmentId: one(search, "department"),
    status: (MEMBER_STATUSES as readonly string[]).includes(status ?? "")
      ? (status as MemberStatus)
      : undefined,
  };
}

/**
 * The member records (FR-6, #22), for Membership Administrators and Super Administrators: by
 * name, filtered by HBC, department and status (so the members of any one HBC or department are
 * a filter away), a search that posts its terms, and the CSV export (FR-12,
 * #25). Viewing the list is not recorded (D31); a search, opening a record and an export are.
 */
export default async function MembersPage({ searchParams }: { searchParams: Promise<Search> }) {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const filters = filtersOf(await searchParams);
  const db = await getDb();
  const [{ items, total }, hbcs, departments, units, phoneChanges] = await Promise.all([
    listMembers(db, filters),
    listActiveHbcs(db),
    listActiveDepartments(db),
    unitNames(db),
    listPendingPhoneChanges(db),
  ]);
  const requesters = await staffNames(
    db,
    phoneChanges.map((p) => p.requestedByUserId),
  );
  const filtered = Object.values(filters).some(Boolean);
  // A link from the overview or the units page may name a unit that has since been deactivated:
  // it is still listed, so the filter shows what it is filtering by.
  const withChosen = (
    active: { id: string; name: string }[],
    id: string | undefined,
    names: Map<string, string>,
  ) =>
    id && names.has(id) && !active.some((u) => u.id === id)
      ? [...active, { id, name: `${names.get(id)} (inactive)` }]
      : active;
  const hbcChoices = withChosen(hbcs, filters.hbcId, units.hbcs);
  const departmentChoices = withChosen(departments, filters.departmentId, units.departments);
  const heading = [
    filters.hbcId && units.hbcs.get(filters.hbcId),
    filters.departmentId && units.departments.get(filters.departmentId),
  ].filter(Boolean);

  return (
    <StaffShell staff={staff} current="members">
      <h1 className="text-title">Members</h1>
      <p className="mt-2 text-ink-muted">
        The official registry. Open a record to view it, correct the details, move the member to
        another HBC or change their status.
      </p>

      {phoneChanges.length > 0 && (
        <section aria-labelledby="phone-changes-heading" className="mt-8">
          <h2 id="phone-changes-heading" className="text-subtitle">
            Phone changes waiting for approval
          </h2>
          <p className="mt-2 text-ink-muted">
            An election that counts these members is under way, so a second staff user approves each
            change of mobile number (D58). Open the record to approve or reject it.
          </p>
          <ul className="in-card mt-3 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper text-card">
            {phoneChanges.map((p) => (
              <li key={p.id}>
                <Link
                  href={`/members/${p.memberId}`}
                  className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-5 py-3 hover:bg-mist"
                >
                  <span>{p.fullName ?? REMOVED_NAME}</span>
                  <span className="text-small text-ink-muted">
                    Asked for by {requesters.get(p.requestedByUserId) ?? "a staff member"},{" "}
                    {formatDateTime(p.requestedAt)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <SearchForm />

      <section aria-labelledby="list-heading" className="mt-12">
        <h2 id="list-heading" className="text-subtitle">
          {heading.length ? `Members: ${heading.join(", ")}` : "All members"}
        </h2>
        <form method="get" className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:items-end">
          <Select label="HBC" name="hbc" value={filters.hbcId}>
            <option value="">All HBCs</option>
            {hbcChoices.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </Select>
          <Select label="Department" name="department" value={filters.departmentId}>
            <option value="">All departments</option>
            {departmentChoices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </Select>
          <Select label="Status" name="status" value={filters.status}>
            <option value="">Any status</option>
            {MEMBER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_NAMES[s]}
              </option>
            ))}
          </Select>
          <div className="flex gap-3">
            <button type="submit" className="btn-primary flex-1">
              Filter
            </button>
            {filtered && (
              <Link href="/members" className="btn-text">
                Clear
              </Link>
            )}
          </div>
        </form>

        <p className="mt-6 text-small text-ink-muted" aria-live="polite">
          {total === 0
            ? filtered
              ? "No members match these filters."
              : "The registry has no members yet."
            : items.length < total
              ? `Showing the first ${items.length} of ${total}, by name. Filter or search to find others.`
              : `${total} ${total === 1 ? "member" : "members"}.`}
        </p>
        <MemberList items={items} />
      </section>

      <section aria-labelledby="export-heading" className="mt-12">
        <h2 id="export-heading" className="text-subtitle">
          Export
        </h2>
        <p className="mt-2 text-ink-muted">
          Every active member as a CSV file: FWO number, name, mobile number, HBC and departments.
          Each download is recorded in the audit log, with how many members it holds.
        </p>
        <p className="mt-2 text-ink-muted">
          The file holds members&rsquo; personal details. Keep it only where it is needed, and
          delete it when you are done.
        </p>
        {/* A POST, so no link or reload runs an export (src/app/admin/members/export). */}
        <form method="post" action="/members/export" className="mt-4">
          <button type="submit" className="btn-secondary">
            Download the CSV
          </button>
        </form>
      </section>
    </StaffShell>
  );
}

function Select(props: { label: string; name: string; value?: string; children: ReactNode }) {
  const id = `filter-${props.name}`;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-small text-ink-muted">
        {props.label}
      </label>
      <div className="relative">
        <select
          id={id}
          name={props.name}
          defaultValue={props.value ?? ""}
          className="field cursor-pointer appearance-none pr-12"
        >
          {props.children}
        </select>
        <ChevronIcon className="pointer-events-none absolute top-1/2 right-4 -translate-y-1/2 text-ink-muted" />
      </div>
    </div>
  );
}
