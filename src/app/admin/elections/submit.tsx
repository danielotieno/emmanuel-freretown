"use client";

import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { AlertIcon, CheckIcon } from "@/components/icons";

/** A form's button: busy, with a spinner, while its own action posts (DESIGN.md §8). */
export function Submit({ className, children }: { className: string; children: ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending || undefined} className={className}>
      {pending && <span aria-hidden="true" className="spinner" />}
      {children}
    </button>
  );
}

/** What a form's action answered: a refusal in words, or that it is done. */
export function Outcome({ state }: { state: { error?: string; done?: string } }) {
  if (state.error) {
    return (
      <p role="alert" className="flex gap-2 text-error">
        <AlertIcon className="mt-1" />
        <span>{state.error}</span>
      </p>
    );
  }
  if (!state.done) return null;
  return (
    <p role="status" className="flex gap-3 rounded-xl bg-mist p-4">
      <CheckIcon size="size-5" />
      <span>{state.done}</span>
    </p>
  );
}
