// The connectors screen (docs/specs/spec-connector-health.md Decision 1/2/3/
// 5/6, plan-deliver-connector-health.md WP2/WP3): on mount fetches
// `GET /api/accounts/connectors/health` (the tenant's full pull-connector
// health list) AND (WP3) `GET /api/accounts/connectors/webhook-health` (the
// tenant's full webhook-container health list) — no pagination parameter on
// either, per Decision 1/Assumption A4 — and owns every piece of CLIENT-side
// view state derived from each: sort column/direction, the "needs attention
// only" filter, and pagination windowing, kept independent per section (a
// failure/retry in one section never affects the other — UX & Design →
// Flows' partial-failure principle, restated at screen scope here even
// though the dashboard's own two-source aggregation is WP4's job).
// Delegates every render decision to `ConnectorsPanel` (sibling file), the
// presentation piece — split per `ConflictsScreen`/`ConflictsPanel`'s own
// precedent.
//
// WP5 extended this file with the pull-connector remediation actions
// (docs/specs/spec-connector-health.md Decision 3): fetches `GET /session`
// (to learn the viewer's own role — the admin-only "Retry sync now"/"Clear
// quarantine" actions render only for `role: 'admin'`, same mechanism
// `MembersScreen`/`ConflictsScreen` already use), owns the per-row
// retry-request state and the clear-quarantine confirm-modal state, and
// posts to `POST /connectors/{instance}/{container}/retry` /
// `.../clear-quarantine`. WP6 (this revision) extends this file further with
// the webhook remediation action: owns the webhook section's own per-row
// redeliver-request state, and posts to
// `POST /webhook-containers/{id}/redeliver` — same async/request-accepted
// shape as pull's "Retry sync now," no confirm Modal (Decision 3: redelivery
// is non-destructive and idempotent).
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ConnectorHealthSummaryDto, SessionResponse, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

import {
  clearConnectorQuarantine,
  getConnectorHealth,
  getSession,
  getWebhookHealth,
  redeliverParkedEvents,
  retryConnectorSync,
  type ApiClientDeps,
} from "../../api/client";
import {
  connectorRowKey,
  ConnectorsPanel,
  type ConnectorRetryRowState,
  type ConnectorSortColumn,
  type SortDirection,
  type WebhookRedeliverRowState,
  type WebhookSortColumn,
} from "./ConnectorsPanel";
import { connectorNeedsAttention, webhookNeedsAttention } from "./connector-health-rules.js";

import { describeApiError } from "../../lib/describe-api-error.js";

/** How long a success/request-accepted toast stays visible before
 *  auto-dismissing — mirrors ConflictsScreen's own `TOAST_DURATION_MS`
 *  (generous enough that no test needs to wait for it to disappear;
 *  rule-testing.md: no sleep-based waits — tests only assert the toast
 *  appears). */
const TOAST_DURATION_MS = 5_000;

/** Non-Functional Requirements → Performance: "render without pagination
 * for tenants with ≤50 containers per family ... beyond that, cursor-
 * paginate identically to ConflictsPanel." */
const PAGE_SIZE = 50;

/** Maps a rejected api-client call to the message this screen renders — same
 * §3.6-style status rows the members/license/conflicts screens establish. */
function compareConnectors(a: ConnectorHealthSummaryDto, b: ConnectorHealthSummaryDto, column: ConnectorSortColumn, direction: SortDirection): number {
  const dir = direction === "ascending" ? 1 : -1;
  switch (column) {
    case "connectorInstance":
      return dir * a.connectorInstance.localeCompare(b.connectorInstance);
    case "containerKey":
      return dir * a.containerKey.localeCompare(b.containerKey);
    case "status":
      return dir * a.status.localeCompare(b.status);
    case "lastIncrementalAt":
      return dir * (a.lastIncrementalAt ?? "").localeCompare(b.lastIncrementalAt ?? "");
    default:
      return 0;
  }
}

const WEBHOOK_COMPARATORS = new Map<WebhookSortColumn, (a: WebhookContainerHealthSummaryDto, b: WebhookContainerHealthSummaryDto) => number>([
  ["name", (a, b) => a.name.localeCompare(b.name)],
  // No backend-computed status field for webhook containers — sort by the
  // two raw fields the Badge tone is derived from, parked count first.
  ["status", (a, b) => a.parkedCount - b.parkedCount || Number(a.lastError !== null) - Number(b.lastError !== null)],
  ["lastReceivedAt", (a, b) => (a.lastReceivedAt ?? "").localeCompare(b.lastReceivedAt ?? "")],
  ["parkedCount", (a, b) => a.parkedCount - b.parkedCount],
]);

function compareWebhookContainers(
  a: WebhookContainerHealthSummaryDto,
  b: WebhookContainerHealthSummaryDto,
  column: WebhookSortColumn,
  direction: SortDirection,
): number {
  const dir = direction === "ascending" ? 1 : -1;
  const compare = WEBHOOK_COMPARATORS.get(column);
  return compare === undefined ? 0 : dir * compare(a, b);
}

export interface ConnectorsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function ConnectorsScreen({ apiDeps = {} }: ConnectorsScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [allConnectors, setAllConnectors] = useState<ConnectorHealthSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // WP5's own state — pull-connector remediation actions (Decision 3).
  // Keyed by connectorRowKey(connectorInstance, containerKey); a row with no
  // entry renders as idle in ConnectorsPanel.
  const [retryRowState, setRetryRowState] = useState<Record<string, ConnectorRetryRowState>>({});
  const [quarantineTarget, setQuarantineTarget] = useState<ConnectorHealthSummaryDto | null>(null);
  const [quarantineSubmitting, setQuarantineSubmitting] = useState(false);
  const [quarantineError, setQuarantineError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Detail sheet: held by key so it always shows the freshest fetched row.
  const [detailKey, setDetailKey] = useState<string | null>(null);

  const [sortColumn, setSortColumn] = useState<ConnectorSortColumn>("connectorInstance");
  const [sortDirection, setSortDirection] = useState<SortDirection>("ascending");
  const [needsAttentionOnly, setNeedsAttentionOnly] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // WP3's own state — the "Webhook connectors" section's independent fetch/
  // sort/filter/pagination, mirroring the pull-connector state above field
  // for field so a failure/retry/sort/filter/page in one section never
  // touches the other.
  const [allWebhookContainers, setAllWebhookContainers] = useState<WebhookContainerHealthSummaryDto[]>([]);
  const [webhookLoading, setWebhookLoading] = useState(true);
  const [webhookLoadError, setWebhookLoadError] = useState<string | null>(null);

  const [webhookSortColumn, setWebhookSortColumn] = useState<WebhookSortColumn>("name");
  const [webhookSortDirection, setWebhookSortDirection] = useState<SortDirection>("ascending");
  const [webhookNeedsAttentionOnly, setWebhookNeedsAttentionOnly] = useState(false);
  const [webhookVisibleCount, setWebhookVisibleCount] = useState(PAGE_SIZE);

  // WP6's own state — the webhook section's remediation action (Decision
  // 3). Keyed by containerId; a row with no entry renders as idle in
  // ConnectorsPanel — mirrors retryRowState above field for field.
  const [webhookRedeliverRowState, setWebhookRedeliverRowState] = useState<Record<string, WebhookRedeliverRowState>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sessionResponse, response] = await Promise.all([getSession(apiDeps), getConnectorHealth(apiDeps)]);
      setSession(sessionResponse);
      setAllConnectors(response.connectorHealth);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see MembersScreen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // WP5 — a QUIET re-fetch of the pull-connector list after a successful
  // "Clear quarantine" (UX & Design → Flows: "the row's fields refresh in
  // place"), deliberately distinct from `load()` above: it never toggles
  // `loading`/`loadError`, so the table stays visibly rendered throughout
  // instead of flashing back to the Skeleton state for an action that
  // already succeeded. Returns whether the refresh itself succeeded — the
  // row's fields staying stale after an otherwise-successful mutation is
  // real information the caller (`handleConfirmClearQuarantine`) needs, not
  // something to swallow silently: a caller that ignored this would keep
  // showing an unconditional success Toast even when the row visibly never
  // updated, misleading the admin into thinking the UI is current when it
  // isn't.
  const refreshConnectorsQuietly = useCallback(async (): Promise<boolean> => {
    try {
      const response = await getConnectorHealth(apiDeps);
      setAllConnectors(response.connectorHealth);
      return true;
    } catch {
      // The row simply keeps showing its last-known (now possibly-stale)
      // state until the next successful load/retry — reported to the
      // caller via the return value, not thrown, since the CLEAR-QUARANTINE
      // action itself already succeeded and must not be reported as failed.
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadWebhook = useCallback(async () => {
    setWebhookLoading(true);
    setWebhookLoadError(null);
    try {
      const response = await getWebhookHealth(apiDeps);
      setAllWebhookContainers(response.webhookHealth);
    } catch (cause) {
      setWebhookLoadError(describeApiError(cause));
    } finally {
      setWebhookLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void load();
    void loadWebhook();
  }, [load, loadWebhook]);

  const filtered = useMemo(
    () => (needsAttentionOnly ? allConnectors.filter(connectorNeedsAttention) : allConnectors),
    [allConnectors, needsAttentionOnly],
  );

  const sorted = useMemo(
    () => [...filtered].sort((a, b) => compareConnectors(a, b, sortColumn, sortDirection)),
    [filtered, sortColumn, sortDirection],
  );

  const visibleConnectors = sorted.slice(0, visibleCount);
  const hasNextPage = sorted.length > visibleConnectors.length;

  const webhookFiltered = useMemo(
    () => (webhookNeedsAttentionOnly ? allWebhookContainers.filter(webhookNeedsAttention) : allWebhookContainers),
    [allWebhookContainers, webhookNeedsAttentionOnly],
  );

  const webhookSorted = useMemo(
    () => [...webhookFiltered].sort((a, b) => compareWebhookContainers(a, b, webhookSortColumn, webhookSortDirection)),
    [webhookFiltered, webhookSortColumn, webhookSortDirection],
  );

  const visibleWebhookContainers = webhookSorted.slice(0, webhookVisibleCount);
  const hasWebhookNextPage = webhookSorted.length > visibleWebhookContainers.length;

  function handleSort(column: ConnectorSortColumn): void {
    setVisibleCount(PAGE_SIZE);
    if (column === sortColumn) {
      setSortDirection((prev) => (prev === "ascending" ? "descending" : "ascending"));
      return;
    }
    setSortColumn(column);
    setSortDirection("ascending");
  }

  function handleToggleNeedsAttentionOnly(): void {
    setVisibleCount(PAGE_SIZE);
    setNeedsAttentionOnly((prev) => !prev);
  }

  function handleWebhookSort(column: WebhookSortColumn): void {
    setWebhookVisibleCount(PAGE_SIZE);
    if (column === webhookSortColumn) {
      setWebhookSortDirection((prev) => (prev === "ascending" ? "descending" : "ascending"));
      return;
    }
    setWebhookSortColumn(column);
    setWebhookSortDirection("ascending");
  }

  function handleToggleWebhookNeedsAttentionOnly(): void {
    setWebhookVisibleCount(PAGE_SIZE);
    setWebhookNeedsAttentionOnly((prev) => !prev);
  }

  useEffect(() => {
    if (toast === null) {
      return;
    }
    const timer = setTimeout(() => { setToast(null); }, TOAST_DURATION_MS);
    return () => { clearTimeout(timer); };
  }, [toast]);

  const isAdmin = session?.role === "admin";
  const detailRow = detailKey === null ? null : (allConnectors.find((r) => connectorRowKey(r.connectorInstance, r.containerKey) === detailKey) ?? null);

  // WP5 — "Retry sync now" (Decision 3: asynchronous, enqueue-and-
  // acknowledge). The button shows its loading/disabled state immediately
  // (Non-Functional Requirements → Performance's 100ms target — a
  // client-side state change, not network-dependent); on the enqueue call
  // succeeding, records `requestedAt` (the transient "Retry requested at
  // HH:MM:SS" line) and shows a request-accepted Toast — the row's own
  // status Badge is left showing its last-known state (Decision 3: this is
  // not a success/failure outcome, the actual sync hasn't completed yet).
  // On failure of the enqueue call itself, an inline row-level error
  // appears and the button re-enables.
  async function handleRetryConnectorSync(row: ConnectorHealthSummaryDto): Promise<void> {
    const key = connectorRowKey(row.connectorInstance, row.containerKey);
    setRetryRowState((prev) => ({ ...prev, [key]: { submitting: true, error: null, requestedAt: prev[key]?.requestedAt ?? null } }));
    try {
      await retryConnectorSync(row.connectorInstance, row.containerKey, apiDeps);
      setRetryRowState((prev) => ({ ...prev, [key]: { submitting: false, error: null, requestedAt: new Date().toISOString() } }));
      setToast(`Sync retry requested for ${row.connectorInstance}/${row.containerKey}`);
    } catch (cause) {
      setRetryRowState((prev) => ({ ...prev, [key]: { submitting: false, error: describeApiError(cause), requestedAt: prev[key]?.requestedAt ?? null } }));
    }
  }

  // WP6 — "Redeliver parked events" (Decision 3: asynchronous, enqueue-and-
  // acknowledge — same shape as handleRetryConnectorSync above). On the
  // enqueue call succeeding, records `requestedAt` (the transient
  // "Redelivery requested at HH:MM:SS" line) and shows a request-accepted
  // Toast — the row's own status Badge is left showing its last-known state
  // (the actual redelivery hasn't completed yet). On failure of the enqueue
  // call itself, an inline row-level error appears and the button
  // re-enables.
  async function handleRedeliverParkedEvents(row: WebhookContainerHealthSummaryDto): Promise<void> {
    const key = row.containerId;
    setWebhookRedeliverRowState((prev) => ({
      ...prev,
      [key]: { submitting: true, error: null, requestedAt: prev[key]?.requestedAt ?? null },
    }));
    try {
      await redeliverParkedEvents(row.containerId, apiDeps);
      setWebhookRedeliverRowState((prev) => ({
        ...prev,
        [key]: { submitting: false, error: null, requestedAt: new Date().toISOString() },
      }));
      setToast(`Redelivery requested for ${row.name}`);
    } catch (cause) {
      setWebhookRedeliverRowState((prev) => ({
        ...prev,
        [key]: { submitting: false, error: describeApiError(cause), requestedAt: prev[key]?.requestedAt ?? null },
      }));
    }
  }

  function handleOpenClearQuarantine(row: ConnectorHealthSummaryDto): void {
    setQuarantineError(null);
    setQuarantineTarget(row);
  }

  // Guarded against `quarantineSubmitting` (bug fix — mirrors iteration 65's
  // `use-confirm-action.ts`/iteration 69's `ConflictsScreen` fix for the
  // identical class of race): `handleConfirmClearQuarantine`'s
  // `clearConnectorQuarantine` call has no abort mechanism, so previously a
  // Cancel click (or Escape, which wires to this same handler via
  // `useModalFocusTrap`) while the request was still in flight only hid the
  // modal — the mutation still completed, still refreshed the row, and still
  // popped a "Quarantine cleared" success Toast, silently doing the exact
  // thing the admin had just explicitly cancelled.
  function handleCloseClearQuarantine(): void {
    if (quarantineSubmitting) {
      return;
    }
    setQuarantineTarget(null);
    setQuarantineError(null);
  }

  // WP5 — "Clear quarantine" (Decision 3: SYNCHRONOUS). On success, the
  // modal closes, the pull-connector list is quietly re-fetched so the
  // row's fields refresh in place with the final cleared state (UX &
  // Design → Flows), and a success Toast confirms it.
  async function handleConfirmClearQuarantine(): Promise<void> {
    if (!quarantineTarget) {
      return;
    }
    const target = quarantineTarget;
    setQuarantineSubmitting(true);
    setQuarantineError(null);
    try {
      await clearConnectorQuarantine(target.connectorInstance, target.containerKey, apiDeps);
      setQuarantineTarget(null);
      const refreshed = await refreshConnectorsQuietly();
      setToast(
        refreshed
          ? `Quarantine cleared for ${target.connectorInstance}/${target.containerKey}`
          : `Quarantine cleared for ${target.connectorInstance}/${target.containerKey} — refresh the page to see the updated status`,
      );
    } catch (cause) {
      setQuarantineError(describeApiError(cause));
    } finally {
      setQuarantineSubmitting(false);
    }
  }

  return (
    <ConnectorsPanel
      loading={loading}
      error={loadError}
      onRetry={() => { void load(); }}
      allConnectorsCount={allConnectors.length}
      visibleConnectors={visibleConnectors}
      sortColumn={sortColumn}
      sortDirection={sortDirection}
      onSort={handleSort}
      needsAttentionOnly={needsAttentionOnly}
      onToggleNeedsAttentionOnly={handleToggleNeedsAttentionOnly}
      hasNextPage={hasNextPage}
      onNextPage={() => { setVisibleCount((prev) => prev + PAGE_SIZE); }}
      isAdmin={isAdmin}
      retryRowState={retryRowState}
      onRetryConnectorSync={(r) => { void handleRetryConnectorSync(r); }}
      quarantineTarget={quarantineTarget}
      quarantineSubmitting={quarantineSubmitting}
      quarantineError={quarantineError}
      onOpenClearQuarantine={handleOpenClearQuarantine}
      onCloseClearQuarantine={handleCloseClearQuarantine}
      onConfirmClearQuarantine={() => { void handleConfirmClearQuarantine(); }}
      toast={toast}
      webhookLoading={webhookLoading}
      webhookError={webhookLoadError}
      onWebhookRetry={() => { void loadWebhook(); }}
      allWebhookContainersCount={allWebhookContainers.length}
      webhookFirst={allWebhookContainers.some(webhookNeedsAttention) && !allConnectors.some(connectorNeedsAttention)}
      visibleWebhookContainers={visibleWebhookContainers}
      webhookSortColumn={webhookSortColumn}
      webhookSortDirection={webhookSortDirection}
      onWebhookSort={handleWebhookSort}
      webhookNeedsAttentionOnly={webhookNeedsAttentionOnly}
      onToggleWebhookNeedsAttentionOnly={handleToggleWebhookNeedsAttentionOnly}
      hasWebhookNextPage={hasWebhookNextPage}
      onWebhookNextPage={() => { setWebhookVisibleCount((prev) => prev + PAGE_SIZE); }}
      webhookRedeliverRowState={webhookRedeliverRowState}
      onRedeliverParkedEvents={(r) => { void handleRedeliverParkedEvents(r); }}
      detailRow={detailRow}
      onOpenDetails={(r) => {
        setDetailKey(connectorRowKey(r.connectorInstance, r.containerKey));
      }}
      onCloseDetails={() => {
        setDetailKey(null);
      }}
      apiDeps={apiDeps}
    />
  );
}
