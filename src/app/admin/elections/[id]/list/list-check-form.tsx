"use client";

import { useActionState } from "react";
import { AlertIcon } from "@/components/icons";
import { recordListCheckAction, type ListCheckState } from "../../safeguard-actions";
import { Submit } from "../../submit";

/**
 * The list as a printable sheet (#139, D58, D62): numbered names, a box per row for the signer,
 * and the signature lines. An HBC's: the box marks anyone who doesn't belong. A department's
 * (`roster`, #171): the box marks who belongs, and the ticked members are confirmed. On screen,
 * the same boxes are the committee member's entry of the signed sheet, with who signed, as what
 * and when. The row numbers are the printed ones, so two members with the same name are told
 * apart. The list code is printed on the sheet, and typed back from the signed sheet, so a list
 * that changed after it was printed is refused rather than entered against row numbers that
 * moved; a department's form also sends every row it showed, so a list that changed since the
 * page was opened is refused rather than read as unticked. Until the check is recorded; after,
 * the sheet only.
 */
export function ListCheckForm(props: {
  electionId: string;
  /** A department election: the leader marks who belongs (#171, D62). */
  roster: boolean;
  recorded: boolean;
  rows: { number: number; memberId: string; name: string | null }[];
  /** The list code (`XXXX-XXXX`), printed on the sheet and typed back from the signed one. */
  code: string;
  roles: { value: string; name: string }[];
  /** The unit and election, at the top of the sheet. */
  heading: string;
  printedOn: string;
  openedOn?: string;
}) {
  const [state, record] = useActionState<ListCheckState, FormData>(recordListCheckAction, {});
  const field = props.roster ? "belongs" : "removed";
  const ticked = new Set(state.typed?.[field] ?? []);
  const entering = !props.recorded;
  const boxHeading = props.roster ? "Belongs" : "Doesn't belong";

  return (
    <form action={record} noValidate className="mt-8 space-y-8" key={state.at}>
      <input type="hidden" name="electionId" value={props.electionId} />
      <section aria-labelledby="sheet-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="sheet-heading" className="text-subtitle">
            {props.heading}
          </h2>
          <button
            type="button"
            data-print="hide"
            onClick={() => window.print()}
            className="btn-secondary"
          >
            Print the list
          </button>
        </div>
        <p className="mt-2 text-ink-muted">
          List code <span className="font-medium text-ink tabular-nums">{props.code}</span>. Names
          only. Printed {props.printedOn}. {props.rows.length}{" "}
          {props.rows.length === 1 ? "name" : "names"}.{" "}
          {props.roster
            ? "Everyone who declared this department before nominations opened. Mark each person who belongs to the department, then sign and date the sheet. Only those marked can vote in this election."
            : "Mark anyone who doesn't belong in this list of voters, then sign and date the sheet."}
        </p>
        <table className="in-card mt-4 w-full overflow-hidden rounded-2xl border border-line bg-paper text-left">
          <thead className="text-small text-ink-muted">
            <tr className="border-b border-line">
              <th scope="col" className="w-16 px-4 py-3 font-normal">
                No.
              </th>
              <th scope="col" className="px-4 py-3 font-normal">
                Name
              </th>
              <th scope="col" className="w-40 px-4 py-3 font-normal">
                {boxHeading}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {props.rows.map((row) => (
              <tr key={row.memberId}>
                <td className="px-4 py-2 tabular-nums">{row.number}</td>
                <td className="px-4 py-2">
                  <label htmlFor={`${field}-${row.number}`}>{row.name ?? "A removed name"}</label>
                </td>
                <td className="px-4 py-2">
                  {props.roster && entering && (
                    <input type="hidden" name="listed" value={row.memberId} />
                  )}
                  <input
                    id={`${field}-${row.number}`}
                    type="checkbox"
                    name={field}
                    value={row.memberId}
                    disabled={!entering}
                    defaultChecked={ticked.has(row.memberId)}
                    aria-label={`${row.name ?? "A removed name"}: ${boxHeading.toLowerCase()}`}
                    className="size-5 accent-brand"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-8 hidden gap-8 print:grid print:grid-cols-3">
          <p>Signed: ____________________</p>
          <p>Name and role: ____________________</p>
          <p>Date: ____________</p>
        </div>
      </section>

      {entering && (
        <section
          aria-labelledby="record-heading"
          data-print="hide"
          className="in-card space-y-5 rounded-2xl border border-line bg-paper p-5 sm:p-6"
        >
          <h2 id="record-heading" className="text-subtitle">
            Record the signed list
          </h2>
          <p className="text-ink-muted">
            {props.roster
              ? "Tick in the list above everyone the signer marked as belonging: they are confirmed as members of the department and can vote. Anyone left unticked can't vote in this election."
              : "Tick in the list above everyone the signer marked as not belonging: they leave the list of voters."}{" "}
            The record is final and can&apos;t be changed after. The signed sheet stays with the
            committee and is destroyed when the electorate is removed (D62).
          </p>
          {state.error && (
            <p role="alert" className="flex gap-2 text-error">
              <AlertIcon className="mt-1" />
              <span>{state.error}</span>
            </p>
          )}
          {state.errors?.[field] && <p className="text-error">{state.errors[field]}</p>}
          <div className="space-y-2">
            <label htmlFor="listCode" className="block text-ink">
              List code on the signed sheet
            </label>
            <p id="listCode-hint" className="text-small text-ink-muted">
              Type it from the paper, printed at the top of the sheet, not from this page: if the
              list changed after it was printed, the codes differ and the sheet must be printed
              again.
            </p>
            <input
              id="listCode"
              name="listCode"
              defaultValue={state.typed?.listCode ?? ""}
              maxLength={20}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={state.errors?.listCode ? true : undefined}
              aria-describedby={
                state.errors?.listCode ? "listCode-hint listCode-error" : "listCode-hint"
              }
              className="field max-w-[12rem] tabular-nums uppercase"
            />
            {state.errors?.listCode && (
              <p id="listCode-error" className="text-error">
                {state.errors.listCode}
              </p>
            )}
          </div>
          <fieldset className="space-y-2" aria-describedby="signerRole-error">
            <legend className="text-ink">Who signed</legend>
            {props.roles.map((role) => (
              <label key={role.value} className="option">
                <input
                  type="radio"
                  name="signerRole"
                  value={role.value}
                  defaultChecked={state.typed?.signerRole === role.value}
                  className="mt-1 size-5 shrink-0 accent-brand"
                />
                <span>{role.name}</span>
              </label>
            ))}
            {state.errors?.signerRole && (
              <p id="signerRole-error" className="text-error">
                {state.errors.signerRole}
              </p>
            )}
          </fieldset>
          <div className="space-y-2">
            <label htmlFor="signerName" className="block text-ink">
              Their name
            </label>
            <input
              id="signerName"
              name="signerName"
              defaultValue={state.typed?.signerName ?? ""}
              maxLength={120}
              autoComplete="off"
              aria-invalid={state.errors?.signerName ? true : undefined}
              aria-describedby={state.errors?.signerName ? "signerName-error" : undefined}
              className="field"
            />
            {state.errors?.signerName && (
              <p id="signerName-error" className="text-error">
                {state.errors.signerName}
              </p>
            )}
          </div>
          <div className="space-y-2">
            <label htmlFor="signedOn" className="block text-ink">
              Date signed
            </label>
            <input
              id="signedOn"
              name="signedOn"
              type="date"
              min={props.openedOn}
              max={props.printedOn}
              defaultValue={state.typed?.signedOn ?? ""}
              aria-invalid={state.errors?.signedOn ? true : undefined}
              aria-describedby={state.errors?.signedOn ? "signedOn-error" : undefined}
              className="field max-w-[12rem] tabular-nums"
            />
            {state.errors?.signedOn && (
              <p id="signedOn-error" className="text-error">
                {state.errors.signedOn}
              </p>
            )}
          </div>
          <label className="option">
            <input
              type="checkbox"
              name="confirm"
              aria-describedby={state.errors?.confirm ? "confirm-error" : undefined}
              className="mt-1 size-5 shrink-0 accent-brand"
            />
            <span>
              This matches the signed list, and I understand the record can&apos;t be changed.
              {state.errors?.confirm && (
                <span id="confirm-error" className="mt-1 block text-error">
                  {state.errors.confirm}
                </span>
              )}
            </span>
          </label>
          <Submit className="btn-save w-full sm:w-auto">Record the list check</Submit>
        </section>
      )}
    </form>
  );
}
