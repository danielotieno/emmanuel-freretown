import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { getDb } from "@/app/_lib/db";
import { requireStaff } from "@/app/_lib/staff";
import { CheckIcon, ChevronIcon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { listActiveDepartments, listActiveHbcs, unitNames } from "@/modules/organisation";
import {
  listQueueEvents,
  listReviewQueue,
  QUEUE_FLAGS,
  type QueueFilters,
  type QueueFlag,
} from "@/modules/registration";
import { formatDateTime } from "./format";
import { messageFor } from "../_components/message-for";
import { StaffShell } from "../_components/staff-shell";

export const metadata: Metadata = { title: "Review queue · Staff" };

const FLAG_NAMES: Record<QueueFlag, string> = {
  FWO_CONFLICT: "FWO conflict",
  PHONE_CONFLICT: "Phone conflict",
  NEW_MEMBER: "New member",
};

const DONE_MESSAGES: Record<string, string> = {
  approved: "Approved. The member record was created.",
  rejected: "Rejected.",
  correction: "Correction requested.",
  withdrawn: "Withdrawn.",
};

type Search = Record<string, string | string[] | undefined>;

function one(search: Search, name: string): string | undefined {
  const value = search[name];
  return typeof value === "string" && value ? value.slice(0, 200) : undefined;
}

/** The filters from the URL: only ids, codes and event names, never personal data (rule 2). */
function filtersOf(search: Search): QueueFilters {
  const channel = one(search, "channel");
  const flag = one(search, "flag");
  return {
    hbcId: one(search, "hbc"),
    departmentId: one(search, "department"),
    channel: channel === "SELF" || channel === "ASSISTED" ? channel : undefined,
    flag: (QUEUE_FLAGS as readonly string[]).includes(flag ?? "") ? (flag as QueueFlag) : undefined,
    eventLabel: one(search, "event"),
  };
}

/**
 * The review queue (FR-4, #19): submitted registrations, oldest first, for Membership
 * Administrators and Super Administrators. Viewing the queue is not recorded (D31); opening a
 * registration is.
 */
export default async function ReviewQueuePage({ searchParams }: { searchParams: Promise<Search> }) {
  const staff = await requireStaff("MEMBERSHIP_ADMIN");
  const search = await searchParams;
  const filters = filtersOf(search);
  const db = await getDb();
  const [{ items, total }, hbcs, departments, events, units] = await Promise.all([
    listReviewQueue(db, filters),
    listActiveHbcs(db),
    listActiveDepartments(db),
    listQueueEvents(db),
    unitNames(db),
  ]);
  const done = messageFor(DONE_MESSAGES, search.done);
  const filtered = Object.values(filters).some(Boolean);

  return (
    <StaffShell staff={staff} current="review">
      <h1 className="text-title">Review queue</h1>
      <p className="mt-2 text-ink-muted">
        Registrations waiting for a decision, oldest first. Open one to see its details and decide.
      </p>

      {done && (
        <p role="status" className="mt-6 flex gap-3 rounded-xl bg-mist p-4">
          <CheckIcon size="size-5" />
          <span>{done}</span>
        </p>
      )}

      <form method="get" className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 lg:items-end">
        <Select label="HBC" name="hbc" value={filters.hbcId}>
          <option value="">All HBCs</option>
          {hbcs.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name}
            </option>
          ))}
        </Select>
        <Select label="Department" name="department" value={filters.departmentId}>
          <option value="">All departments</option>
          {departments.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </Select>
        <Select label="Channel" name="channel" value={filters.channel}>
          <option value="">Both channels</option>
          <option value="SELF">Self-registration</option>
          <option value="ASSISTED">Assisted</option>
        </Select>
        <Select label="Flag" name="flag" value={filters.flag}>
          <option value="">Any</option>
          {QUEUE_FLAGS.map((f) => (
            <option key={f} value={f}>
              {FLAG_NAMES[f]}
            </option>
          ))}
        </Select>
        <Select label="Event" name="event" value={filters.eventLabel}>
          <option value="">Any event</option>
          {events.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </Select>
        <div className="flex gap-3">
          <button type="submit" className="btn-primary flex-1">
            Filter
          </button>
          {filtered && (
            <Link href="/review" className="btn-text">
              Clear
            </Link>
          )}
        </div>
      </form>

      <p className="mt-6 text-small text-ink-muted" aria-live="polite">
        {total === 0
          ? filtered
            ? "No registrations match these filters."
            : "Nothing is waiting for review."
          : items.length < total
            ? `Showing the oldest ${items.length} of ${total}.`
            : `${total} waiting.`}
      </p>

      {items.length > 0 && (
        <div className="in-card mt-3 overflow-hidden rounded-2xl border border-line bg-paper text-card">
          {/* Column names for the rows below, on screens wide enough to hold them in a line. */}
          <div
            aria-hidden="true"
            className="hidden grid-cols-12 gap-4 border-b border-line bg-cloud px-5 py-2.5 text-xs font-medium text-ink-muted lg:grid"
          >
            <span className="col-span-2">Reference</span>
            <span className="col-span-3">Name</span>
            <span className="col-span-3">HBC and departments</span>
            <span className="col-span-2">Received</span>
          </div>
          <ul className="divide-y divide-line">
            {items.map((item) => {
              const names = item.departmentIds
                .map((id) => units.departments.get(id))
                .filter((name): name is string => !!name)
                .sort((a, b) => a.localeCompare(b));
              return (
                <li key={item.id}>
                  <Link
                    href={`/review/${item.id}`}
                    className="grid gap-x-4 gap-y-1.5 px-5 py-4 text-ink no-underline transition-colors hover:bg-mist lg:grid-cols-12 lg:items-center"
                  >
                    <span className="font-medium text-brand tabular-nums lg:col-span-2">
                      {item.reference}
                    </span>
                    <span className="lg:col-span-3">
                      <span className="block">{item.fullName}</span>
                      {(item.fwoConflict || item.phoneConflict || item.isNewMember) && (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {item.fwoConflict && (
                            <Badge variant="flag">{FLAG_NAMES.FWO_CONFLICT}</Badge>
                          )}
                          {item.phoneConflict && (
                            <Badge variant="flag">{FLAG_NAMES.PHONE_CONFLICT}</Badge>
                          )}
                          {item.isNewMember && (
                            <Badge variant="flag">{FLAG_NAMES.NEW_MEMBER}</Badge>
                          )}
                        </span>
                      )}
                    </span>
                    <span className="lg:col-span-3">
                      <span className="block">
                        {item.hbcId ? units.hbcs.get(item.hbcId) : "HBC to be set"}
                      </span>
                      <span className="block text-small text-ink-muted">
                        {names.length ? names.join(", ") : "No department"}
                      </span>
                    </span>
                    <span className="text-small text-ink-muted lg:col-span-2">
                      <span className="block">{formatDateTime(item.submittedAt)}</span>
                      {item.channel === "SELF" ? "Self" : `Assisted · ${item.eventLabel ?? ""}`}
                    </span>
                    <span className="row-open mt-1 justify-self-start lg:col-span-2 lg:mt-0 lg:justify-self-end">
                      Review
                      <ArrowRight aria-hidden="true" className="size-4" />
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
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
