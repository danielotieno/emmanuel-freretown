"use client";

import { useActionState } from "react";
import type { ElectionStatus } from "@/modules/elections";
import { confirmKeyAction, setKeyAction } from "../actions";
import { Outcome, Submit } from "../submit";

/**
 * The election's public key, for Election Committee Members only (ADR 0004 §1): paste the key
 * the ballot-keys tool shows, then type the fingerprint the keyholders read from their tool.
 * Before voting opens that confirmation is stored, and voting can't open without it; after
 * voting closes the same check is made again and recorded.
 */
export function KeyForms(props: {
  electionId: string;
  version: number;
  status: ElectionStatus;
  fingerprint: string | null;
  confirmed: boolean;
}) {
  const [entered, enter] = useActionState(setKeyAction, {});
  const [checked, check] = useActionState(confirmKeyAction, {});
  const before = props.status === "NOMINATIONS_CLOSED";
  const atClose = props.status === "VOTING_CLOSED" || props.status === "TALLIED";
  return (
    <div className="mt-4 space-y-6">
      {props.fingerprint ? (
        <div className="in-card rounded-2xl border border-line bg-paper p-5">
          <p className="text-small text-ink-muted">
            Fingerprint{props.confirmed ? " · Confirmed before voting" : " · Not confirmed yet"}
          </p>
          <p className="mt-1 font-mono text-lg tracking-wide break-words">{props.fingerprint}</p>
        </div>
      ) : (
        <p className="text-ink-muted">
          No key yet. The keyholders make it with the ballot-keys tool; only the public key is
          entered here.
        </p>
      )}

      {before && (
        <form key={`key-${entered.at}`} action={enter} noValidate className="space-y-3">
          <input type="hidden" name="electionId" value={props.electionId} />
          <input type="hidden" name="version" value={props.version} />
          <div className="space-y-1.5">
            <label htmlFor="public-key" className="block text-small text-ink-muted">
              {props.fingerprint ? "Replace the public key" : "Public key, pasted from the tool"}
            </label>
            <textarea
              id="public-key"
              name="publicKey"
              rows={3}
              maxLength={400}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={props.fingerprint ? "public-key-note" : undefined}
              className="field h-auto py-3 font-mono text-sm break-all"
            />
          </div>
          {props.fingerprint && (
            <p id="public-key-note" className="text-small text-ink-muted">
              A new key clears the confirmation: the fingerprint must be confirmed again.
            </p>
          )}
          <Outcome state={entered} />
          <Submit className="btn-secondary">
            {props.fingerprint ? "Replace key" : "Enter key"}
          </Submit>
        </form>
      )}

      {props.fingerprint && (before || atClose) && (
        <form key={`fp-${checked.at}`} action={check} noValidate className="space-y-3">
          <input type="hidden" name="electionId" value={props.electionId} />
          <div className="space-y-1.5">
            <label htmlFor="fingerprint" className="block text-small text-ink-muted">
              {atClose
                ? "Check again at close: the fingerprint the keyholders read from their tool"
                : "The fingerprint the keyholders read from their tool"}
            </label>
            <input
              id="fingerprint"
              name="fingerprint"
              maxLength={80}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="field font-mono"
            />
          </div>
          <Outcome state={checked} />
          <Submit className="btn-save">Confirm fingerprint</Submit>
        </form>
      )}
    </div>
  );
}
