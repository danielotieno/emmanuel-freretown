"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { AlertIcon, CheckIcon } from "@/components/icons";
import type { PaperTallyPosition } from "@/modules/elections";
import {
  confirmOnlineTotalsAction,
  confirmTotalsAction,
  enterOnlineTotalsAction,
  enterTotalsAction,
} from "./actions";

const ACTIONS = {
  paper: { enter: enterTotalsAction, confirm: confirmTotalsAction },
  online: { enter: enterOnlineTotalsAction, confirm: confirmOnlineTotalsAction },
};

/**
 * One position's totals, paper (D72) or online (from the offline tally sheet, #36): boxes to
 * enter them, or to enter them again while they are unconfirmed; a confirm button for a
 * committee member who didn't enter them; and the figures alone once confirmed. Online totals
 * have no spoilt line.
 */
export function TotalsForm({
  kind,
  electionId,
  position,
  editable,
}: {
  kind: "paper" | "online";
  electionId: string;
  position: PaperTallyPosition;
  editable: boolean;
}) {
  const [entered, enter] = useActionState(ACTIONS[kind].enter, {});
  const [confirmed, confirm] = useActionState(ACTIONS[kind].confirm, {});
  const ballotsLabel = kind === "paper" ? "Paper ballots" : "Online ballots";
  // The message of whichever action ran last, so an old refusal never sits beside a new result.
  const last = (confirmed.at ?? 0) > (entered.at ?? 0) ? confirmed : entered;
  const error = last.error;
  const key = position.positionId;
  const fixed = position.confirmed || !editable;
  const lines = [
    ...position.candidates.map((c) => ({
      name: `votes.${c.candidateId}`,
      label: c.name ?? "Candidate",
      votes: c.votes,
    })),
    { name: "abstentions", label: "Abstentions", votes: position.abstentions },
    ...(kind === "paper"
      ? [{ name: "spoilt", label: "Spoilt ballots", votes: position.spoilt }]
      : []),
  ];
  return (
    <section
      aria-labelledby={`position-${key}`}
      className="in-card mt-6 rounded-2xl border border-line bg-paper p-5 sm:p-6"
    >
      <h2 id={`position-${key}`} className="text-subtitle">
        {position.title}
      </h2>
      <p className="mt-1 text-small text-ink-muted">
        {position.confirmed
          ? "Confirmed by a second committee member. Final."
          : !position.entered
            ? "Not entered yet."
            : position.enteredByYou
              ? "Entered by you. Another committee member must confirm these totals."
              : kind === "paper"
                ? "Entered by another committee member. Check each figure against the count, then confirm."
                : "Entered by another committee member. Check each figure against the printed tally sheet, then confirm."}
      </p>
      {error && (
        <p id={`error-${key}`} role="alert" className="mt-3 flex gap-2 text-error">
          <AlertIcon className="mt-1" />
          <span>{error}</span>
        </p>
      )}
      {!error && last.done && (
        <p role="status" className="mt-3 flex gap-3 rounded-xl bg-mist p-4">
          <CheckIcon size="size-5" />
          <span>{last.done === "confirmed" ? "Confirmed." : "Saved."}</span>
        </p>
      )}
      {fixed ? (
        <dl className="mt-4 divide-y divide-line">
          {lines.map((line) => (
            <div key={line.name} className="flex justify-between gap-4 py-2.5">
              <dt>{line.label}</dt>
              <dd className="tabular-nums">{line.votes ?? "–"}</dd>
            </div>
          ))}
          <div className="flex justify-between gap-4 py-2.5 font-medium">
            <dt>{ballotsLabel}</dt>
            <dd className="tabular-nums">{position.ballots ?? "–"}</dd>
          </div>
        </dl>
      ) : (
        <>
          <form action={enter} noValidate className="mt-4 space-y-3">
            <input type="hidden" name="electionId" value={electionId} />
            <input type="hidden" name="positionId" value={position.positionId} />
            {lines.map((line) => (
              <div
                key={line.name}
                className="grid grid-cols-[minmax(0,1fr)_6.5rem] items-center gap-4"
              >
                <label htmlFor={`${key}-${line.name}`}>{line.label}</label>
                <input
                  id={`${key}-${line.name}`}
                  name={line.name}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  // A refused save gives back what was typed, so no figure is lost.
                  defaultValue={entered.typed?.[line.name] ?? line.votes ?? ""}
                  aria-invalid={entered.error ? true : undefined}
                  aria-describedby={error ? `error-${key}` : undefined}
                  className="field text-right tabular-nums"
                />
              </div>
            ))}
            {position.ballots !== null && (
              <p className="flex justify-between gap-4 border-t border-line pt-3 font-medium">
                <span>{ballotsLabel}, as entered</span>
                <span className="tabular-nums">{position.ballots}</span>
              </p>
            )}
            <Button className="btn-secondary w-full sm:w-auto">
              {position.entered ? "Save new totals" : "Save totals"}
              <span className="sr-only"> for {position.title}</span>
            </Button>
          </form>
          {position.entered && !position.enteredByYou && (
            <form action={confirm} className="mt-3">
              <input type="hidden" name="electionId" value={electionId} />
              <input type="hidden" name="positionId" value={position.positionId} />
              {/* The saved figures this officer is shown: confirmed only if still the same. */}
              {lines.map((line) => (
                <input key={line.name} type="hidden" name={line.name} value={line.votes ?? ""} />
              ))}
              <Button className="btn-primary w-full sm:w-auto">
                Confirm these totals<span className="sr-only"> for {position.title}</span>
              </Button>
            </form>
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
