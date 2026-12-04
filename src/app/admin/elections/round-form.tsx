"use client";

import { useActionState } from "react";
import { createRoundAction } from "./actions";
import { Outcome, Submit } from "./submit";

/** Names a new round (D56), such as "Elections 2027". */
export function RoundForm() {
  const [state, action] = useActionState(createRoundAction, {});
  return (
    <form action={action} noValidate className="mt-4 space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex-1 space-y-1.5">
          <label htmlFor="round-title" className="block text-small text-ink-muted">
            Name of the round
          </label>
          <input
            id="round-title"
            name="title"
            maxLength={120}
            autoComplete="off"
            defaultValue={state.typed?.title}
            aria-invalid={state.error ? true : undefined}
            className="field"
          />
        </div>
        <Submit className="btn-save">Create round</Submit>
      </div>
      <Outcome state={state} />
    </form>
  );
}
