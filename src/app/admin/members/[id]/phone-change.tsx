"use client";

import { useActionState } from "react";
import { Outcome, Submit } from "../../elections/submit";
import {
  approvePhoneChangeAction,
  rejectPhoneChangeAction,
  withdrawPhoneChangeAction,
} from "./actions";

/**
 * A phone change held for a second staff user (D58), on the member's page: approve or reject it
 * when someone else asked for it, withdraw or reject it when you did. The actions check again.
 */
export function PhoneChangeDecision(props: {
  memberId: string;
  phoneChangeId: string;
  /** Whether the staff user looking asked for it. */
  mine: boolean;
}) {
  const [approved, approve] = useActionState(approvePhoneChangeAction, {});
  const [rejected, reject] = useActionState(rejectPhoneChangeAction, {});
  const [withdrawn, withdraw] = useActionState(withdrawPhoneChangeAction, {});
  const hidden = (
    <>
      <input type="hidden" name="memberId" value={props.memberId} />
      <input type="hidden" name="phoneChangeId" value={props.phoneChangeId} />
    </>
  );
  return (
    <div className="mt-4 space-y-3">
      <Outcome state={approved} />
      <Outcome state={rejected} />
      <Outcome state={withdrawn} />
      <div className="flex flex-wrap gap-3">
        {props.mine ? (
          <form action={withdraw}>
            {hidden}
            <Submit className="btn-secondary">Withdraw the change</Submit>
          </form>
        ) : (
          <>
            <form action={approve}>
              {hidden}
              <Submit className="btn-save">Approve the new number</Submit>
            </form>
            <form action={reject}>
              {hidden}
              <Submit className="btn-secondary">Reject</Submit>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
