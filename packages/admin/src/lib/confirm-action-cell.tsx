// Shared two-step confirm/cancel/retry PRESENTATIONAL block (code-review
// finding). ApiKeysScreen/MembersScreen (x2)/OAuthClientsScreen each
// re-implemented this identical JSX by hand on top of the already-shared
// `useConfirmAction` state machine (use-confirm-action.ts) — extracting the
// STATE MACHINE alone didn't close the duplication, since every call site
// still hand-rolled the same confirm/cancel button pair plus the inline
// error+retry block. Mirrors use-confirm-action.ts's own precedent (that
// file's header comment: MembersScreen alone had two byte-identical copies
// of the state machine before that extraction) — same fix, one layer up.
import { Button, Stack, Text } from "@knowhow/ui";

import type { ConfirmAction } from "./use-confirm-action.js";

export interface ConfirmActionCellProps<TId extends string> {
  action: ConfirmAction<TId>;
  id: TId;
  /** The first-click button's label (e.g. "Revoke", "Remove"). */
  activeLabel: string;
  /** The second-click ("are you sure") button's label (e.g. "Confirm
   *  revoke", "Confirm remove"). */
  confirmLabel: string;
  /** MembersScreen's own admin-only gating — every button disabled for a
   *  `member`-role viewer. Omitted (never disabled) by every other caller. */
  disabled?: boolean;
}

/** Renders the confirm/cancel button pair (or, once armed, the confirm-step
 *  pair) plus the row's own inline error+retry block — the same shape
 *  `useConfirmAction`'s own doc comment describes: a first click arms
 *  confirmation, a second click runs the mutation, and a failed run's error
 *  doubles as the row's "Retry" (D12: no auto-retry, ever). Callers that
 *  only want this rendered for a subset of rows (e.g. `status === "active"`)
 *  wrap the whole call in their own conditional — the error/retry block
 *  is safe to gate the same way, since `action.errors[id]` is only ever set
 *  while a run has failed and the underlying mutation has NOT yet
 *  succeeded (see `useConfirmAction`'s `run` — a successful call clears the
 *  entry in the same tick it applies the mutation's effect). */
export function ConfirmActionCell<TId extends string>({ action, id, activeLabel, confirmLabel, disabled }: ConfirmActionCellProps<TId>) {
  // Bug fix: `execute` (e.g. `apiDelete(...)`) has no cancellation
  // mechanism, so a "Cancel" click while the mutation is actually in flight
  // previously only hid the confirm UI — the mutation completed anyway,
  // silently applying its effect after the admin had explicitly cancelled.
  // Disabling Cancel (and Confirm/Retry, to also stop a double-submit) for
  // the rest of the in-flight window closes that gap; `action.cancel`
  // itself additionally no-ops in this window as a second layer of defense
  // (see its own doc comment).
  const submitting = action.submittingId === id;
  return (
    <>
      {action.confirmingId === id ? (
        <Stack gap="2xs">
          <Button intent="secondary" onClick={() => { action.run(id); }} disabled={disabled || submitting}>
            {confirmLabel}
          </Button>
          {/* Otherwise never disabled, even when `disabled` is set for the
           *  others — dismissing a confirm step is a pure local UI action,
           *  not a mutation, so MembersScreen's own two call sites never
           *  gated it on `isAdmin` either. */}
          <Button intent="ghost" onClick={() => { action.cancel(id); }} disabled={submitting}>
            Cancel
          </Button>
        </Stack>
      ) : (
        <Button intent="ghost" onClick={() => { action.confirm(id); }} disabled={disabled}>
          {activeLabel}
        </Button>
      )}
      {action.errors[id] ? (
        <Stack gap="2xs">
          <Text size="xs" role="alert">
            {action.errors[id]}
          </Text>
          <Button intent="secondary" onClick={() => { action.run(id); }} disabled={disabled || submitting}>
            Retry
          </Button>
        </Stack>
      ) : null}
    </>
  );
}
