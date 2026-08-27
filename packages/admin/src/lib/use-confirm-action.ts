// Shared two-step confirm/retry per-row action state machine (code-review
// finding). ApiKeysScreen/MembersScreen/OAuthClientsScreen each re-implemented
// this identical shape by hand — a `*ConfirmingId` gate armed by a first
// click ("Revoke"/"Remove"), a second click ("Confirm revoke"/"Confirm
// remove") that runs the mutation, and a per-row `*Errors` record whose
// entry doubles as the row's own inline "Retry" (D12: no auto-retry — a
// failed attempt only ever re-runs on an explicit click, never on its own).
// MembersScreen alone had TWO byte-identical copies of this (remove member,
// revoke invitation) before this extraction. Mirrors describe-api-error.ts's
// own precedent (that file's header comment: extracted once already, from
// six near-identical copies, for the same reason).
import { useState } from "react";

import { describeApiError } from "./describe-api-error.js";

export interface ConfirmAction<TId extends string> {
  /** The id currently armed for confirmation, or null when no row is in the
   *  confirm step. */
  confirmingId: TId | null;
  /** Arms `id` for confirmation — the row's first click. */
  confirm: (id: TId) => void;
  /** Disarms without running anything — the row's "Cancel" click. */
  cancel: () => void;
  /** Per-id error message from the most recently failed run, if any. */
  errors: Record<string, string>;
  /** Runs the action for `id` — the row's second ("Confirm …") click, and
   *  also what a failed row's own "Retry" re-issues, unchanged. */
  run: (id: TId) => Promise<void>;
}

export interface UseConfirmActionOptions {
  /** Overrides the shared default error copy — MembersScreen's own 409
   *  "last admin" case is the one existing example. Defaults to the shared
   *  describeApiError. */
  describeError?: (cause: unknown) => string;
}

export function useConfirmAction<TId extends string>(
  execute: (id: TId) => Promise<void>,
  options: UseConfirmActionOptions = {},
): ConfirmAction<TId> {
  const describeError = options.describeError ?? describeApiError;
  const [confirmingId, setConfirmingId] = useState<TId | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function run(id: TId): Promise<void> {
    try {
      await execute(id);
      setConfirmingId((current) => (current === id ? null : current));
      setErrors((prev) => {
        if (!(id in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[id];
        return next;
      });
    } catch (cause) {
      setErrors((prev) => ({ ...prev, [id]: describeError(cause) }));
    }
  }

  return {
    confirmingId,
    confirm: setConfirmingId,
    cancel: () => setConfirmingId(null),
    errors,
    run,
  };
}
