"use client";

import { useActionState, useState } from "react";
import { nominateAction } from "../../actions";
import { MemberPicker } from "../../member-picker";
import { Outcome, Submit } from "../../submit";

/**
 * One nomination: who is nominated, by whom, seconded by whom, and whether it came beforehand
 * or from the floor (D17). The choices stay in the page after a refusal, so nothing is picked
 * twice.
 */
export function NominateForm({
  electionId,
  positionId,
}: {
  electionId: string;
  positionId: string;
}) {
  const [state, action] = useActionState(nominateAction, {});
  const [source, setSource] = useState<"PRE" | "FLOOR">("PRE");
  const [accepted, setAccepted] = useState(false);
  return (
    <form action={action} noValidate className="mt-8 space-y-6">
      <input type="hidden" name="electionId" value={electionId} />
      <input type="hidden" name="positionId" value={positionId} />
      <MemberPicker name="memberId" label="Candidate" />
      <MemberPicker name="nominatedByMemberId" label="Nominator" />
      <MemberPicker name="secondedByMemberId" label="Seconder" />
      <fieldset className="space-y-2">
        <legend className="text-small text-ink-muted">How it was made</legend>
        {(
          [
            ["PRE", "Beforehand", "Handed in before the meeting."],
            ["FLOOR", "From the floor", "Made at the meeting, through the presiding officer."],
          ] as const
        ).map(([value, label, about]) => (
          <label key={value} className="option">
            <input
              type="radio"
              name="source"
              value={value}
              checked={source === value}
              onChange={() => setSource(value)}
              className="mt-1 size-4 accent-brand"
            />
            <span>
              {label}
              <span className="block text-ink-muted">{about}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          name="accepted"
          checked={accepted}
          onChange={(e) => setAccepted(e.target.checked)}
          className="mt-1 size-4 accent-brand"
        />
        <span>The nominee has already accepted</span>
      </label>
      <Outcome state={state} />
      <Submit className="btn-save">Enter nomination</Submit>
    </form>
  );
}
