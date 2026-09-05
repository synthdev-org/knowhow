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
  /** The id whose `execute` call is currently in flight, or null. Distinct
   *  from `confirmingId` (which stays set for the whole confirm-step render,
   *  including while a run is pending) — callers use this to disable the
   *  "Cancel"/"Confirm"/"Retry" buttons while a mutation is actually
   *  underway (bug fix — see `cancel`'s own doc comment for why). */
  submittingId: TId | null;
  /** Arms `id` for confirmation — the row's first click. */
  confirm: (id: TId) => void;
  /** Disarms without running anything — the row's "Cancel" click. Also
   *  clears any error recorded for `id` (bug fix — see this function's own
   *  implementation comment): otherwise a prior failed `run()` leaves a
   *  live "Retry" button behind that survives Cancel and re-issues the
   *  mutation with NO further confirmation at all.
   *
   *  A no-op while `submittingId === id` (bug fix): `execute` has no
   *  cancellation mechanism (it's a bare `Promise`, e.g. `apiDelete(...)`),
   *  so a `cancel()` mid-flight previously only hid the confirm UI while the
   *  mutation kept running underneath — it would still complete (removing
   *  the member/revoking the key, etc.) with no further confirmation at
   *  all, exactly contradicting the admin's explicit Cancel click. Callers
   *  additionally disable the Cancel button itself while `submittingId ===
   *  id` (`ConfirmActionCell`) so this guard is normally unreachable from
   *  the UI — it stays here as the state machine's own invariant, not
   *  something only enforced one layer up. */
  cancel: (id: TId) => void;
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
  const [submittingId, setSubmittingId] = useState<TId | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function run(id: TId): Promise<void> {
    setSubmittingId(id);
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
    } finally {
      setSubmittingId((current) => (current === id ? null : current));
    }
  }

  function cancel(id: TId): void {
    if (submittingId === id) {
      // See this field's own doc comment on `ConfirmAction.cancel`: `run`
      // has no way to actually abort `execute`, so disarming here would
      // just hide the confirm UI while the mutation completed anyway.
      return;
    }
    setConfirmingId((current) => (current === id ? null : current));
    // Bug fix: `cancel` previously only disarmed `confirmingId`, leaving a
    // prior failed run's error (and the "Retry" button `ConfirmActionCell`
    // renders for it, independent of the armed/disarmed state) behind
    // forever — a single stray click on that stale "Retry" then re-ran the
    // mutation with no confirmation step at all. Clearing the error here
    // means Cancel truly cancels: nothing further can happen for `id`
    // without the admin re-arming (first click) and re-confirming (second
    // click) from scratch, same as if nothing had ever failed.
    setErrors((prev) => {
      if (!(id in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  return {
    confirmingId,
    submittingId,
    confirm: setConfirmingId,
    cancel,
    errors,
    run,
  };
}
