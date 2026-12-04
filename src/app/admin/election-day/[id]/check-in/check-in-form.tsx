"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { AlertIcon, CheckIcon } from "@/components/icons";
import type { Voter } from "@/modules/elections";
import { checkInAction, findVotersAction, type CheckInState } from "../../actions";

const STATES: Record<Voter["state"], string> = {
  not_voted: "Not voted yet",
  voted_online: "Voted online",
  checked_in: "Checked in",
  voted_online_and_paper: "Voted online, paper ballot given",
};

/**
 * Find a voter by FWO number or name, then check them in. The terms are posted and kept only in
 * this page's memory, never in the URL (rule 2); each search is recorded with its number of
 * results (D31). One state serves both forms, so a check-in updates the list in place.
 */
export function CheckInForm({ electionId }: { electionId: string }) {
  const [state, dispatch] = useActionState(
    async (previous: CheckInState, form: FormData) =>
      form.get("intent") === "check-in"
        ? checkInAction(previous, form)
        : findVotersAction(previous, form),
    {},
  );
  return (
    <section aria-labelledby="find-heading" className="mt-8">
      <h2 id="find-heading" className="text-subtitle">
        Find a member
      </h2>
      <form
        action={dispatch}
        role="search"
        className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end"
      >
        <input type="hidden" name="electionId" value={electionId} />
        <div className="flex-1 space-y-1.5">
          <label htmlFor="voter-query" className="block text-small text-ink-muted">
            FWO number or name
          </label>
          <input
            id="voter-query"
            name="query"
            type="search"
            defaultValue={state.query}
            maxLength={120}
            autoComplete="off"
            aria-invalid={state.error ? true : undefined}
            aria-describedby={state.error ? "voter-query-error" : undefined}
            className="field"
          />
        </div>
        <Button className="btn-primary">Search</Button>
      </form>
      {state.error && (
        <p id="voter-query-error" className="mt-3 flex gap-2 text-error">
          <AlertIcon className="mt-1" />
          <span>{state.error}</span>
        </p>
      )}
      {state.notice && (
        <p
          role="status"
          className={`mt-4 flex gap-3 rounded-xl p-4 ${state.notice.tone === "ok" ? "bg-mist" : "bg-error/5"}`}
        >
          {state.notice.tone === "ok" ? (
            <CheckIcon size="size-5" />
          ) : (
            <AlertIcon className="mt-1" />
          )}
          <span>{state.notice.text}</span>
        </p>
      )}
      {state.voters && (
        <>
          <p className="mt-4 text-small text-ink-muted" aria-live="polite">
            {state.total === 0
              ? "No one in this election's list matches. At an official election they get no ballot; at a pilot, a paper ballot under the paper rules."
              : state.voters.length < (state.total ?? 0)
                ? `Showing ${state.voters.length} of ${state.total} matches. Type more to narrow it down.`
                : `${state.total} ${state.total === 1 ? "match" : "matches"}.`}
          </p>
          {state.voters.length > 0 && (
            <ul className="in-card mt-3 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-paper">
              {state.voters.map((voter) => (
                <li
                  key={voter.memberId}
                  className="grid gap-2 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4"
                >
                  <div>
                    <p>{voter.fullName}</p>
                    <p className="text-small text-ink-muted">
                      FWO <span className="tabular-nums">{voter.fwoNumber}</span> ·{" "}
                      {voter.canVote ? STATES[voter.state] : "Record closed: can't vote"}
                    </p>
                  </div>
                  {voter.canVote &&
                    (voter.state === "not_voted" || voter.state === "voted_online") && (
                      <form action={dispatch}>
                        <input type="hidden" name="intent" value="check-in" />
                        <input type="hidden" name="electionId" value={electionId} />
                        <input type="hidden" name="memberId" value={voter.memberId} />
                        <Button className="btn-secondary w-full sm:w-auto">
                          Check in<span className="sr-only"> {voter.fullName}</span>
                        </Button>
                      </form>
                    )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function Button({ className, children }: { className: string; children: React.ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending || undefined} className={className}>
      {pending && <span aria-hidden="true" className="spinner" />}
      {children}
    </button>
  );
}
