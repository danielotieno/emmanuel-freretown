"use client";

import { useId, useState, useTransition } from "react";
import { AlertIcon } from "@/components/icons";
import type { MemberChoice } from "@/modules/elections";
import { findMembersAction, type MemberSearchState } from "./actions";

/**
 * Picks one member by FWO number or name, inside a larger form: the chosen member's id goes in a
 * hidden field called `name`. The terms and the results stay in this page's memory, never in the
 * URL (rule 2); each search is recorded with its number of results (D31). No phone is shown.
 */
export function MemberPicker({ name, label }: { name: string; label: string }) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<MemberSearchState>({});
  const [chosen, setChosen] = useState<MemberChoice | null>(null);
  const [pending, start] = useTransition();
  const search = () => start(async () => setFound(await findMembersAction(query)));

  if (chosen) {
    return (
      <div role="group" aria-label={label}>
        <p className="text-small text-ink-muted">{label}</p>
        <div className="mt-1.5 flex items-center justify-between gap-3 rounded-xl border border-brand bg-mist py-2 pr-2 pl-4">
          <input type="hidden" name={name} value={chosen.memberId} />
          <p className="min-w-0">
            <span className="block truncate">{chosen.fullName}</span>
            <span className="block text-small text-ink-muted">
              FWO <span className="tabular-nums">{chosen.fwoNumber}</span> · {chosen.hbcName}
            </span>
          </p>
          <button type="button" className="btn-text shrink-0" onClick={() => setChosen(null)}>
            Change<span className="sr-only"> the {label.toLowerCase()}</span>
          </button>
        </div>
      </div>
    );
  }
  return (
    <div role="group" aria-label={label}>
      <label htmlFor={id} className="block text-small text-ink-muted">
        {label}: FWO number or name
      </label>
      <div className="mt-1.5 flex gap-2">
        <input
          id={id}
          type="search"
          value={query}
          maxLength={120}
          autoComplete="off"
          aria-invalid={found.error ? true : undefined}
          aria-describedby={`${id}-status`}
          className="field min-w-0 flex-1"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Enter searches; it must not send the form this picker sits in.
            if (e.key === "Enter") {
              e.preventDefault();
              search();
            }
          }}
        />
        <button
          type="button"
          disabled={pending}
          aria-busy={pending || undefined}
          className="btn-secondary shrink-0"
          onClick={search}
        >
          {pending && <span aria-hidden="true" className="spinner" />}
          Find<span className="sr-only"> the {label.toLowerCase()}</span>
        </button>
      </div>
      <div id={`${id}-status`} aria-live="polite">
        {found.error && (
          <p className="mt-2 flex gap-2 text-error">
            <AlertIcon className="mt-1" />
            <span>{found.error}</span>
          </p>
        )}
        {found.members && (
          <p className="mt-2 text-small text-ink-muted">
            {found.total === 0
              ? "No member matches."
              : found.members.length < (found.total ?? 0)
                ? `Showing ${found.members.length} of ${found.total} matches. Type more to narrow it down.`
                : `${found.total} ${found.total === 1 ? "match" : "matches"}. Choose one.`}
          </p>
        )}
      </div>
      {found.members && found.members.length > 0 && (
        <ul className="mt-2 divide-y divide-line overflow-hidden rounded-xl border border-line bg-paper">
          {found.members.map((member) => (
            <li key={member.memberId}>
              <button
                type="button"
                className="block w-full cursor-pointer px-4 py-2.5 text-left transition-colors hover:bg-mist"
                onClick={() => {
                  setChosen(member);
                  setFound({});
                  setQuery("");
                }}
              >
                <span className="block">{member.fullName}</span>
                <span className="block text-small text-ink-muted">
                  FWO <span className="tabular-nums">{member.fwoNumber}</span> · {member.hbcName}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
