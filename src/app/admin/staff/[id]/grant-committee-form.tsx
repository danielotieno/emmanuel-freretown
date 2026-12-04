"use client";

import { useState } from "react";
import { MemberPicker } from "../../elections/member-picker";
import { grantCommitteeAction } from "../actions";

/**
 * Grants Election Committee Member (D62): with the person's own member record, picked by
 * search, or recording that they have none. The database then refuses that member a candidacy
 * while the grant is active.
 */
export function GrantCommitteeForm({ userId }: { userId: string }) {
  const [record, setRecord] = useState<"member" | "none">("member");
  return (
    <form action={grantCommitteeAction} className="space-y-3">
      <input type="hidden" name="userId" value={userId} />
      <fieldset className="space-y-2">
        <legend className="sr-only">Their member record</legend>
        {(
          [
            ["member", "They are a member of this church"],
            ["none", "They have no member record"],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="option">
            <input
              type="radio"
              name="record"
              value={value}
              checked={record === value}
              onChange={() => setRecord(value)}
              className="mt-1 size-4 accent-brand"
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      {record === "member" && <MemberPicker name="memberId" label="Member record" />}
      <button type="submit" className="btn-save">
        Grant Election Committee Member
      </button>
    </form>
  );
}
