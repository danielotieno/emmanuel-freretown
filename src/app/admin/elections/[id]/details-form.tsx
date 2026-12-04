"use client";

import { useActionState } from "react";
import { updateDetailsAction } from "../actions";
import { Outcome, Submit } from "../submit";

/**
 * An election's title, voting window and online voting, editable up to NOMINATIONS_CLOSED. The
 * version read with the page goes back with the form, so a change made meanwhile is never
 * overwritten: the module answers `stale`.
 */
export function DetailsForm(props: {
  electionId: string;
  version: number;
  title: string;
  onlineVoting: boolean;
  opens: string;
  closes: string;
}) {
  const [state, action] = useActionState(updateDetailsAction, {});
  const typed = state.error ? state.typed : undefined;
  return (
    // The key shows what was typed again after a refusal: React clears a form its action ran on.
    <form key={state.at} action={action} noValidate className="mt-4 space-y-5">
      <input type="hidden" name="electionId" value={props.electionId} />
      <input type="hidden" name="version" value={props.version} />
      <div className="space-y-1.5">
        <label htmlFor="details-title" className="block text-small text-ink-muted">
          Title
        </label>
        <input
          id="details-title"
          name="title"
          maxLength={120}
          autoComplete="off"
          defaultValue={typed?.title ?? props.title}
          className="field"
        />
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor="details-opens" className="block text-small text-ink-muted">
            Voting opens
          </label>
          <input
            id="details-opens"
            name="votingOpensAt"
            type="datetime-local"
            defaultValue={typed?.votingOpensAt ?? props.opens}
            aria-describedby="details-zone"
            className="field"
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="details-closes" className="block text-small text-ink-muted">
            Voting closes
          </label>
          <input
            id="details-closes"
            name="votingClosesAt"
            type="datetime-local"
            defaultValue={typed?.votingClosesAt ?? props.closes}
            aria-describedby="details-zone"
            className="field"
          />
        </div>
      </div>
      <p id="details-zone" className="text-small text-ink-muted">
        Times are East Africa Time.
      </p>
      <label className="option">
        <input
          type="checkbox"
          name="onlineVoting"
          defaultChecked={typed ? typed.onlineVoting === "on" : props.onlineVoting}
          className="mt-1 size-4 accent-brand"
        />
        <span>
          Online voting
          <span className="block text-ink-muted">
            Turn it off to run check-in only: members are checked in here and vote on paper.
          </span>
        </span>
      </label>
      <Outcome state={state} />
      <Submit className="btn-save">Save details</Submit>
    </form>
  );
}
