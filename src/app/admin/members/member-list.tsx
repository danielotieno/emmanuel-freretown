import { ArrowRight } from "lucide-react";
import Link from "next/link";
import type { MemberListItem } from "@/modules/membership";
import { REMOVED_NAME, STATUS_NAMES } from "./names";

/**
 * Members as links to their records (FR-6). Shared by the list and the search results. The whole
 * row opens the record, and its last cell says so.
 */
export function MemberList({ items }: { items: MemberListItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="in-card mt-3 overflow-hidden rounded-2xl border border-line bg-paper text-card">
      <div
        aria-hidden="true"
        className="hidden grid-cols-12 gap-4 border-b border-line bg-cloud px-5 py-2.5 text-xs font-medium text-ink-muted sm:grid"
      >
        <span className="col-span-4">Name</span>
        <span className="col-span-2">FWO number</span>
        <span className="col-span-2">HBC</span>
        <span className="col-span-2">Status</span>
      </div>
      <ul className="divide-y divide-line">
        {items.map((item) => (
          <li key={item.id}>
            <Link
              href={`/members/${item.id}`}
              className="grid gap-x-4 gap-y-1 px-5 py-3.5 text-ink no-underline transition-colors hover:bg-mist sm:grid-cols-12 sm:items-center"
            >
              <span className={`sm:col-span-4 ${item.fullName ? "" : "text-ink-muted"}`}>
                {item.fullName ?? REMOVED_NAME}
              </span>
              <span className="text-ink-muted tabular-nums sm:col-span-2">{item.fwoNumber}</span>
              <span className="text-ink-muted sm:col-span-2">{item.hbcName}</span>
              <span className="text-small text-ink-muted sm:col-span-2">
                {STATUS_NAMES[item.status]}
              </span>
              <span className="row-open mt-1 justify-self-start sm:col-span-2 sm:mt-0 sm:justify-self-end">
                Open
                <ArrowRight aria-hidden="true" className="size-4" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
