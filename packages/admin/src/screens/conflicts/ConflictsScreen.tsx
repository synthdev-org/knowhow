// The conflicts screen (spec-reconciliation.md decision 7, "Primary flow"):
// on mount fetches `GET /session` (to learn the viewer's own role — the
// admin-only Dismiss/Revert actions render only for `role: 'admin'`, same
// mechanism `MembersScreen` already uses) and `GET /conflicts` (the current
// page, cursor-paginated). Ships a dismiss/revert modal — mutually
// exclusive per row on `disposition` — that posts to
// `POST /conflicts/{id}/dismiss` or `POST /conflicts/{id}/revert`, updates
// that row's `status` in place on success (no full reload), and shows a
// success toast.
//
// Split per the license screen's own precedent (LicenseScreen.tsx/
// LicenseStatusPanel.tsx): this file is the data-fetching/mutation piece —
// it owns `useEffect`/fetch state (loading/error/success, pagination
// cursor) and the two mutation calls — and delegates every render decision
// to `ConflictsPanel` (sibling file), the presentation piece.
//
// D12 (no mutation is ever auto-retried) applies here too: a failed
// dismiss/revert surfaces inline in the modal with an explicit "Retry"
// action that re-issues the *same* request — nothing resubmits on its own.
//
// Race/already-acted-on (spec's own section): a 409 from dismiss/revert
// (`ApiHttpError.body.error === "already_resolved"`) is handled distinctly
// from every other failure — the modal closes, a danger-toned alert (same
// visual treatment as the top-level load-error alert, but tracked as its
// own `raceMessage` state so it does not gate the table off-screen the way
// a genuine load failure does) shows a specific "already resolved" message
// instead of the generic failure copy, and the current page is re-fetched
// so the affected row's status is never left stale. `raceMessage` is set
// only *after* that re-fetch completes — `load()` unconditionally clears
// `loadError` (not `raceMessage`) at its own start, so setting it before
// the re-fetch would otherwise be wiped by that same statement, given
// React 18+'s automatic batching collapses the pre-`await` state updates
// here into a single render that never shows the message at all.
import { useCallback, useEffect, useState } from "react";

import type { ConflictStatusDto, ConflictSummaryDto, SessionResponse } from "@knowhow/accounts/http-contract";

import {
  ApiHttpError,
  ApiNetworkError,
  dismissConflict,
  getConflicts,
  getSession,
  revertResolution,
  type ApiClientDeps,
} from "../../api/client";
import { ConflictsPanel, type ConflictActionTarget } from "./ConflictsPanel";

import { describeApiError } from "../../lib/describe-api-error.js";

/** How long a success toast stays visible before auto-dismissing. Generous
 * enough that no test needs to wait for it to disappear (rule-testing.md:
 * no sleep-based waits) — tests only assert the toast appears. */
const TOAST_DURATION_MS = 5_000;

/** Maps a rejected api-client call to the message this screen renders — same
 * §3.6-style status rows the members/license screens establish. */
export interface ConflictsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function ConflictsScreen({ apiDeps = {} }: ConflictsScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [conflicts, setConflicts] = useState<ConflictSummaryDto[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The "already resolved" race message — see header comment. Distinct
   * from `loadError` so it never hides the (freshly re-fetched) table the
   * way a genuine load failure does. */
  const [raceMessage, setRaceMessage] = useState<string | null>(null);

  const [actionTarget, setActionTarget] = useState<ConflictActionTarget | null>(null);
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async (targetCursor?: string) => {
    setLoading(true);
    setLoadError(null);
    setRaceMessage(null);
    try {
      const [sessionResponse, conflictsResponse] = await Promise.all([
        getSession(apiDeps),
        getConflicts({ cursor: targetCursor }, apiDeps),
      ]);
      setSession(sessionResponse);
      setConflicts(conflictsResponse.conflicts);
      setCursor(targetCursor);
      setNextCursor(conflictsResponse.nextCursor);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see MembersScreen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (toast === null) {
      return;
    }
    const timer = setTimeout(() => { setToast(null); }, TOAST_DURATION_MS);
    return () => { clearTimeout(timer); };
  }, [toast]);

  const isAdmin = session?.role === "admin";

  function handleOpenAction(conflict: ConflictSummaryDto, action: "dismiss" | "revert"): void {
    setActionError(null);
    setRaceMessage(null);
    setActionTarget({ conflict, action });
  }

  function handleCloseAction(): void {
    // A dismiss/revert POST has no abort mechanism (see api/client.ts) —
    // disarming the modal mid-flight would still let the in-flight mutation
    // land afterward (row status flips, a success toast fires) with no
    // further confirmation, misleading an admin who explicitly cancelled.
    // Mirrors use-confirm-action.ts's identical submittingId guard.
    if (actionSubmitting) {
      return;
    }
    setActionTarget(null);
    setActionError(null);
  }

  async function handleConfirmAction(note: string): Promise<void> {
    if (!actionTarget) {
      return;
    }
    const { conflict, action } = actionTarget;

    setActionSubmitting(true);
    setActionError(null);
    try {
      if (action === "dismiss") {
        await dismissConflict(conflict.id, note, apiDeps);
      } else {
        await revertResolution(conflict.id, note, apiDeps);
      }

      const newStatus: ConflictStatusDto = action === "dismiss" ? "dismissed" : "reverted";
      setConflicts((prev) =>
        prev.map((item) =>
          item.id === conflict.id ? { ...item, status: newStatus, resolvedAt: new Date().toISOString() } : item,
        ),
      );
      setActionTarget(null);
      setToast(action === "dismiss" ? "Conflict dismissed." : "Resolution reverted.");
    } catch (cause) {
      if (cause instanceof ApiHttpError && cause.status === 409) {
        // Race/already-acted-on: close the modal, re-fetch the current page
        // so this row's status is never left stale, THEN set the specific
        // "already resolved" message (see header comment for why the order
        // matters — setting it before the re-fetch would be wiped by
        // `load()`'s own state resets in the same batch).
        setActionTarget(null);
        await load(cursor);
        setRaceMessage("This conflict was already resolved by someone else. The list has been refreshed.");
        return;
      }
      setActionError(describeApiError(cause));
    } finally {
      setActionSubmitting(false);
    }
  }

  return (
    <ConflictsPanel
      loading={loading}
      error={loadError}
      raceMessage={raceMessage}
      conflicts={conflicts}
      isAdmin={isAdmin}
      nextCursor={nextCursor}
      onNextPage={() => { void load(nextCursor); }}
      onRetry={() => { void load(cursor); }}
      actionTarget={actionTarget}
      actionSubmitting={actionSubmitting}
      actionError={actionError}
      onOpenAction={handleOpenAction}
      onCloseAction={handleCloseAction}
      onConfirmAction={(n) => { void handleConfirmAction(n); }}
      toast={toast}
    />
  );
}
