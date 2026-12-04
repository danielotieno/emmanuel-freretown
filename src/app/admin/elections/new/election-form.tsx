"use client";

import { useActionState } from "react";
import { createElectionAction } from "../actions";
import { Outcome, Submit } from "../submit";

interface Choice {
  id: string;
  name: string;
}

/** The new election's title, its round or that it is a pilot (D56), and who votes (D54). */
export function ElectionForm(props: {
  rounds: { id: string; title: string }[];
  hbcs: Choice[];
  departments: Choice[];
}) {
  const [state, action] = useActionState(createElectionAction, {});
  const typed = state.typed ?? {};
  return (
    // The key shows what was typed again after a refusal: React clears a form its action ran on.
    <form key={state.at} action={action} noValidate className="mt-8 space-y-5">
      <div className="space-y-1.5">
        <label htmlFor="election-title" className="block text-small text-ink-muted">
          Title
        </label>
        <input
          id="election-title"
          name="title"
          maxLength={120}
          autoComplete="off"
          defaultValue={typed.title}
          className="field"
        />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="election-round" className="block text-small text-ink-muted">
          Round
        </label>
        <select
          id="election-round"
          name="round"
          defaultValue={typed.round ?? "pilot"}
          className="select"
        >
          <option value="pilot">Pilot: no round</option>
          {props.rounds.map((round) => (
            <option key={round.id} value={round.id}>
              {round.title}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="election-scope" className="block text-small text-ink-muted">
          Who votes
        </label>
        <select
          id="election-scope"
          name="scope"
          defaultValue={typed.scope ?? ""}
          className="select"
        >
          <option value="" disabled>
            Choose
          </option>
          <option value="PARISH">The whole parish (PCC)</option>
          <optgroup label="HBCs">
            {props.hbcs.map((unit) => (
              <option key={unit.id} value={`HBC:${unit.id}`}>
                {unit.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="Departments">
            {props.departments.map((unit) => (
              <option key={unit.id} value={`DEPARTMENT:${unit.id}`}>
                {unit.name}
              </option>
            ))}
          </optgroup>
        </select>
      </div>
      <Outcome state={state} />
      <Submit className="btn-save">Create election</Submit>
    </form>
  );
}
