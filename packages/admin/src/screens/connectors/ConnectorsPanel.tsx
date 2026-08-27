// The presentational half of the connectors screen split (mirrors
// ConflictsScreen.tsx/ConflictsPanel.tsx's own split, per plan-deliver-
// connector-health.md WP2/WP3: `ConnectorsScreen` owns fetch/derived-view
// state (loading/error, client-side sort/filter/pagination over each fetched
// list), this file owns every render decision from plain props alone —
// loading, error+retry, empty (zero-configured vs. filtered-to-zero), the
// "Data sources" AND (WP3) "Webhook connectors" tables (Decision 6's two-
// section requirement), sortable headers, each section's own "needs
// attention only" filter, and pagination.
//
// docs/specs/spec-connector-health.md Decision 1's ListConnectorHealth/
// ListWebhookContainerHealth have no cursor/pagination parameter — each
// returns every configured container for the tenant, per family, in one
// response (Assumption A4's ≤50-container performance ceiling). Pagination
// here is therefore CLIENT-SIDE windowing over each already-fetched list,
// using the same `Pagination`/`PaginationItem` primitives (and the same "no
// page numbers, one Next control" shape) as `ConflictsPanel`'s server-cursor
// pagination — Non-Functional Requirements → Performance's own instruction
// to "cursor-paginate identically to ConflictsPanel" beyond 50 rows.
//
// Status is a `Badge` — never color-only (Decision 6/Accessibility) — using
// three of `@knowhow/ui`'s four tones (danger/neutral/success — no
// `primary`, per Decision 6). Data sources: success ("Healthy"), neutral
// ("Recent error" AND "Never synced" — two distinct labels sharing one tone,
// since the text itself is the signal, not the color), danger
// ("Quarantined"). Webhook connectors: success ("Healthy"), neutral ("Recent
// error"), danger ("Events parked") — no backend-computed status field for
// webhook containers (unlike pull's ConnectorHealthStatus; see list-webhook-
// container-health.ts's own header comment), so the tone is derived here
// directly from `parkedCount`/`lastError`.
//
// WP5 (docs/specs/spec-connector-health.md Decision 3) adds the "Data
// sources" section's admin-only remediation actions: "Retry sync now"
// (always available; async, Decision 3) and "Clear quarantine" (only
// rendered when the row IS quarantined — a no-op otherwise; synchronous,
// confirmed via a Modal). `@knowhow/ui`'s `Modal` has no focus-trap/return
// built in (verified against packages/ui/src/components/modal/modal.tsx —
// no other screen's Modal usage relies on it either), so this file
// implements both LOCALLY for its own Clear-quarantine Modal usage only,
// per UX & Design → Accessibility — not by modifying the shared component.
//
// WP6 (docs/specs/spec-connector-health.md Decision 3) adds the "Webhook
// connectors" section's own admin-only remediation action, "Redeliver
// parked events" — the SAME Toast/inline-error/loading pattern as WP5's
// "Retry sync now" (async, request-accepted acknowledgment; no confirm
// Modal, since redelivery is non-destructive and idempotent, per Decision
// 3/Consistency section).
import { useEffect, useRef, type ReactNode, type RefObject } from "react";

import {
  Alert,
  Badge,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Heading,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  ModalPanel,
  Pagination,
  PaginationItem,
  Skeleton,
  Stack,
  Switch,
  SwitchThumb,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
  Toast,
  ToastTitle,
} from "@knowhow/ui";

import type { ConnectorHealthStatusDto, ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

import { formatDateTime, formatTime } from "../../lib/format-date.js";
import { webhookNeedsAttention } from "./connector-health-rules.js";

export type BadgeTone = "danger" | "neutral" | "success";

/** Distinct tone + label per status (Decision 6/Accessibility: label text,
 * not color alone). `never_synced` and `recent_error` deliberately share
 * the `neutral` tone — `@knowhow/ui`'s `Badge` has no fourth usable tone
 * under Decision 6's restriction (no `primary`), so the label text is what
 * actually distinguishes them, exactly as the accessibility rule intends. */
const STATUS_BADGE: Record<ConnectorHealthStatusDto, { tone: BadgeTone; label: string }> = {
  healthy: { tone: "success", label: "Healthy" },
  recent_error: { tone: "neutral", label: "Recent error" },
  quarantined: { tone: "danger", label: "Quarantined" },
  never_synced: { tone: "neutral", label: "Never synced" },
};

/** One stable key per `(connectorInstance, containerKey)` pair — used both
 * as the table row's own React key (unchanged from before WP5) and as the
 * key into `ConnectorsScreen`'s per-row retry-state map, so both stay in
 * sync by construction. */
export function connectorRowKey(connectorInstance: string, containerKey: string): string {
  return `${connectorInstance}:${containerKey}`;
}

/** Per-row "Retry sync now" state (WP5) — owned by `ConnectorsScreen`,
 * rendered here. `requestedAt` is the last successfully-ENQUEUED request's
 * timestamp (never the sync's actual outcome — Decision 3's async-by-design
 * split; the admin only sees the real outcome on a later reload). */
export interface ConnectorRetryRowState {
  submitting: boolean;
  error: string | null;
  requestedAt: string | null;
}

/** Per-row "Redeliver parked events" state (WP6) — the webhook section's own
 *  mirror of `ConnectorRetryRowState` above, keyed by `containerId` (a
 *  webhook container's own identity — no `(connectorInstance, containerKey)`
 *  composite to mirror `connectorRowKey`'s role for). Same async/request-
 *  accepted shape as the pull-connector "Retry sync now" action (Decision 3:
 *  both are enqueue-and-acknowledge). */
export interface WebhookRedeliverRowState {
  submitting: boolean;
  error: string | null;
  requestedAt: string | null;
}

export type ConnectorSortColumn = "connectorInstance" | "containerKey" | "status" | "lastIncrementalAt";
/** WP3's own sort columns for the "Webhook connectors" section — see
 * ConnectorsScreen.tsx's `compareWebhookContainers` for the comparator. */
export type WebhookSortColumn = "name" | "status" | "lastReceivedAt" | "parkedCount";
export type SortDirection = "ascending" | "descending";

export interface SortableHeaderProps<C extends string> {
  label: string;
  column: C;
  activeColumn: C;
  direction: SortDirection;
  onSort: (column: C) => void;
}

/** A real, focusable `<button>` (not a `<div onClick>`) inside a header cell
 * carrying `role="columnheader"`/`aria-sort` — UX & Design → Accessibility's
 * explicit requirement for sortable column headers, since no other screen in
 * this codebase has one to inherit a precedent from. `aria-sort` lives on the
 * header cell (`TableCellHead`, a styled `<div>` with no implicit ARIA role),
 * not the button — the button is only the interactive control inside the
 * cell, and `aria-sort` is only a supported property of columnheader/
 * rowheader roles (SonarQube typescript:S6811 / jsx-a11y
 * role-supports-aria-props), so the explicit `role="columnheader"` on
 * `TableCellHead` is what makes it valid there. Generic over the column-name
 * union so WP3's "Webhook connectors" table can reuse the exact same header
 * behavior for its own, different set of sortable columns. */
export function SortableHeader<C extends string>({ label, column, activeColumn, direction, onSort }: SortableHeaderProps<C>) {
  const isActive = column === activeColumn;
  const ariaSort: "ascending" | "descending" | "none" = isActive ? direction : "none";
  return (
    <TableCellHead role="columnheader" aria-sort={ariaSort}>
      <button
        type="button"
        className="inline-flex items-center gap-3xs bg-transparent border-none p-0 font-mono text-xs uppercase [letter-spacing:0.04em] text-muted cursor-pointer hover:text-foreground focus-visible:[outline:2px_solid_var(--ds-color-semantic-primary)] focus-visible:[outline-offset:2px]"
        onClick={() => onSort(column)}
      >
        {label}
        {isActive ? <span aria-hidden="true">{direction === "ascending" ? "▲" : "▼"}</span> : null}
      </button>
    </TableCellHead>
  );
}

/** No backend-computed status field for webhook containers (unlike pull's
 * `ConnectorHealthStatusDto`) — Decision 5's predicate is a simple two-field
 * check, so the Badge tone/label is derived here directly, mirroring
 * `STATUS_BADGE`'s role for the pull-connector section above. Parked events
 * take priority over a recent (non-parking) delivery error — the more
 * severe signal per Decision 6 ("Quarantined"/"Events parked" both map to
 * `danger`). Built on `connector-health-rules.ts`'s shared
 * `webhookNeedsAttention` predicate (the SAME check the filter and the
 * dashboard summary use) rather than reimplementing the
 * `parkedCount`/`lastError` field checks here too — only the priority
 * ordering between the two "needs attention" reasons is this function's own
 * concern. */
type WebhookBadgeStatus = "healthy" | "recent_error" | "events_parked";

function deriveWebhookBadgeStatus(row: WebhookContainerHealthSummaryDto): WebhookBadgeStatus {
  if (!webhookNeedsAttention(row)) {
    return "healthy";
  }
  return row.parkedCount > 0 ? "events_parked" : "recent_error";
}

const WEBHOOK_STATUS_BADGE: Record<WebhookBadgeStatus, { tone: BadgeTone; label: string }> = {
  healthy: { tone: "success", label: "Healthy" },
  recent_error: { tone: "neutral", label: "Recent error" },
  events_parked: { tone: "danger", label: "Events parked" },
};

export interface ConnectorsPanelProps {
  /** True while the initial (or a retried) fetch is in flight. */
  loading: boolean;
  /** A user-facing message describing the last failed fetch, or `null`. */
  error: string | null;
  onRetry: () => void;
  /** The full, unfiltered list fetched for this tenant — used to
   * distinguish "zero connectors configured" from "filter zeroed out an
   * otherwise non-empty list". */
  allConnectorsCount: number;
  /** The current page's rows, already filtered/sorted/windowed by
   * `ConnectorsScreen`. */
  visibleConnectors: ConnectorHealthSummaryDto[];
  sortColumn: ConnectorSortColumn;
  sortDirection: SortDirection;
  onSort: (column: ConnectorSortColumn) => void;
  needsAttentionOnly: boolean;
  onToggleNeedsAttentionOnly: () => void;
  /** Whether `visibleConnectors` is a strict subset of the current
   * filtered+sorted list (i.e. a "Next" page exists). */
  hasNextPage: boolean;
  onNextPage: () => void;

  // --- WP5's own props — pull-connector remediation actions (Decision 3).
  // Admin-only; `ConnectorsScreen` resolves `isAdmin` from `GET /session`,
  // same mechanism `MembersScreen`/`ConflictsScreen` already use. ---
  isAdmin: boolean;
  /** Keyed by `connectorRowKey(connectorInstance, containerKey)`. A row with
   *  no entry renders as idle (no transient text, no inline error). */
  retryRowState: Record<string, ConnectorRetryRowState>;
  onRetryConnectorSync: (row: ConnectorHealthSummaryDto) => void;
  /** The row a "Clear quarantine" confirm Modal is currently open for, or
   *  `null`. */
  quarantineTarget: ConnectorHealthSummaryDto | null;
  quarantineSubmitting: boolean;
  quarantineError: string | null;
  onOpenClearQuarantine: (row: ConnectorHealthSummaryDto) => void;
  onCloseClearQuarantine: () => void;
  onConfirmClearQuarantine: () => void;
  /** A success/request-accepted message to show as a toast, or `null` —
   *  shared by both remediation actions (mirrors `ConflictsPanel`'s single
   *  `toast` prop). */
  toast: string | null;

  // --- WP3's own props — the "Webhook connectors" section, same shape as
  // the pull-connector props above, field for field, per its own
  // independent EmptyState/filter/pagination (Decision 6's "two sections"
  // requirement). ---
  webhookLoading: boolean;
  webhookError: string | null;
  onWebhookRetry: () => void;
  allWebhookContainersCount: number;
  visibleWebhookContainers: WebhookContainerHealthSummaryDto[];
  webhookSortColumn: WebhookSortColumn;
  webhookSortDirection: SortDirection;
  onWebhookSort: (column: WebhookSortColumn) => void;
  webhookNeedsAttentionOnly: boolean;
  onToggleWebhookNeedsAttentionOnly: () => void;
  hasWebhookNextPage: boolean;
  onWebhookNextPage: () => void;

  // --- WP6's own props — the webhook remediation action (Decision 3).
  // Admin-only, same isAdmin gate as the pull-connector actions above. ---
  /** Keyed by `containerId`. A row with no entry renders as idle (no
   *  transient text, no inline error) — mirrors `retryRowState` above. */
  webhookRedeliverRowState: Record<string, WebhookRedeliverRowState>;
  onRedeliverParkedEvents: (row: WebhookContainerHealthSummaryDto) => void;
}

interface ConnectorHealthSectionProps {
  heading: string;
  loading: boolean;
  loadingLabel: string;
  error: string | null;
  onRetry: () => void;
  /** The full, unfiltered count — distinguishes "zero configured" from
   *  "filter zeroed out an otherwise non-empty list" (mirrors
   *  `ConnectorsPanelProps.allConnectorsCount`'s own doc comment). */
  allCount: number;
  zeroConfiguredTitle: string;
  zeroConfiguredDescription: ReactNode;
  needsAttentionOnly: boolean;
  onToggleNeedsAttentionOnly: () => void;
  filteredToZeroDescription: string;
  /** The current page's row count — determines whether the table/pagination
   *  render at all, and (with `needsAttentionOnly`) whether the filter
   *  zeroed out an otherwise non-empty list (mirrors
   *  `visibleConnectors.length` at each call site). */
  visibleCount: number;
  hasNextPage: boolean;
  onNextPage: () => void;
  /** The actual `<Table>...</Table>` — the one genuinely different piece
   *  between the two sections (columns, row shape, actions). Rendered only
   *  when there's a non-empty, non-loading, non-errored page to show. */
  children: ReactNode;
}

interface ConnectorHealthSectionDisplayState {
  zeroConfigured: boolean;
  filteredToZero: boolean;
  showRows: boolean;
}

function deriveConnectorHealthSectionState(
  props: Pick<ConnectorHealthSectionProps, "loading" | "error" | "allCount" | "needsAttentionOnly" | "visibleCount">,
): ConnectorHealthSectionDisplayState {
  const { loading, error, allCount, needsAttentionOnly, visibleCount } = props;
  const filteredToZero = !loading && !error && allCount > 0 && needsAttentionOnly && visibleCount === 0;
  return {
    zeroConfigured: !loading && !error && allCount === 0,
    filteredToZero,
    showRows: !loading && !error && !filteredToZero && visibleCount > 0,
  };
}

/** The "Next" pagination control, pulled out of `ConnectorHealthSection` so
 * its keyboard-activation branch (Enter/Space, mirroring native `<button>`
 * behavior on a `role="button"` element) doesn't nest inside that
 * function's own `showRows` branch (SonarQube S3776). */
function NextPageControl({ hasNextPage, onNextPage }: { hasNextPage: boolean; onNextPage: () => void }) {
  const activate = () => {
    if (hasNextPage) {
      onNextPage();
    }
  };
  return (
    <Pagination>
      <PaginationItem
        role="button"
        aria-label="Next page"
        tabIndex={hasNextPage ? 0 : -1}
        aria-disabled={!hasNextPage}
        className={!hasNextPage ? "opacity-40 pointer-events-none cursor-not-allowed" : undefined}
        onClick={activate}
        onKeyDown={(event) => {
          if (hasNextPage && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            activate();
          }
        }}
      >
        Next
      </PaginationItem>
    </Pagination>
  );
}

/** The "Data sources"/"Webhook connectors" shared shell (code-review finding
 * — connectors/health WP7): both sections' loading/error/empty-state/
 * needs-attention-toggle/filtered-empty/pagination structure was duplicated
 * near line-for-line — only the actual table (columns, row rendering,
 * per-row actions) genuinely differs between them, which is exactly the one
 * piece left to each call site as `children`. */
function ConnectorHealthSection(props: ConnectorHealthSectionProps) {
  const {
    heading,
    loading,
    loadingLabel,
    error,
    onRetry,
    zeroConfiguredTitle,
    zeroConfiguredDescription,
    allCount,
    needsAttentionOnly,
    onToggleNeedsAttentionOnly,
    filteredToZeroDescription,
    hasNextPage,
    onNextPage,
    children,
  } = props;
  const { zeroConfigured, filteredToZero, showRows } = deriveConnectorHealthSectionState(props);

  return (
    <Stack gap="sm">
      <Heading size="lg" as="h2">
        {heading}
      </Heading>

      {loading ? (
        <Stack gap="xs" aria-label={loadingLabel}>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </Stack>
      ) : null}

      {error ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{error}</Text>
            <Button intent="secondary" onClick={onRetry}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {zeroConfigured ? (
        <EmptyState>
          <EmptyStateTitle>{zeroConfiguredTitle}</EmptyStateTitle>
          <EmptyStateDescription>{zeroConfiguredDescription}</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !error && allCount > 0 ? (
        <label className="inline-flex items-center gap-xs w-fit cursor-pointer">
          <span className="relative inline-flex">
            <Switch checked={needsAttentionOnly} state={needsAttentionOnly ? "on" : undefined} onChange={onToggleNeedsAttentionOnly} />
            <SwitchThumb state={needsAttentionOnly ? "on" : undefined} className="absolute top-2xs left-2xs pointer-events-none" />
          </span>
          <Text>Needs attention only</Text>
        </label>
      ) : null}

      {filteredToZero ? (
        <EmptyState>
          <EmptyStateTitle>No connectors need attention right now</EmptyStateTitle>
          <EmptyStateDescription>{filteredToZeroDescription}</EmptyStateDescription>
          <Button intent="secondary" onClick={onToggleNeedsAttentionOnly}>
            Clear filter
          </Button>
        </EmptyState>
      ) : null}

      {showRows ? (
        <>
          {children}
          <NextPageControl hasNextPage={hasNextPage} onNextPage={onNextPage} />
        </>
      ) : null}
    </Stack>
  );
}

/** Renders both sections of `/admin/connectors` from props alone: "Data
 * sources" (pull connectors) and (WP3) "Webhook connectors" (push). */
export function ConnectorsPanel({
  loading,
  error,
  onRetry,
  allConnectorsCount,
  visibleConnectors,
  sortColumn,
  sortDirection,
  onSort,
  needsAttentionOnly,
  onToggleNeedsAttentionOnly,
  hasNextPage,
  onNextPage,
  isAdmin,
  retryRowState,
  onRetryConnectorSync,
  quarantineTarget,
  quarantineSubmitting,
  quarantineError,
  onOpenClearQuarantine,
  onCloseClearQuarantine,
  onConfirmClearQuarantine,
  toast,
  webhookLoading,
  webhookError,
  onWebhookRetry,
  allWebhookContainersCount,
  visibleWebhookContainers,
  webhookSortColumn,
  webhookSortDirection,
  onWebhookSort,
  webhookNeedsAttentionOnly,
  onToggleWebhookNeedsAttentionOnly,
  hasWebhookNextPage,
  onWebhookNextPage,
  webhookRedeliverRowState,
  onRedeliverParkedEvents,
}: ConnectorsPanelProps) {
  return (
    <Stack gap="lg" className="max-w-4xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Connectors
      </Heading>

      <ConnectorHealthSection
        heading="Data sources"
        loading={loading}
        loadingLabel="Loading connector health"
        error={error}
        onRetry={onRetry}
        allCount={allConnectorsCount}
        zeroConfiguredTitle="No data-source connectors configured"
        zeroConfiguredDescription={
          <>
            Confluence, Slack, GitHub, and code connectors are configured at deployment time. Once one is set up for
            this tenant, its sync health appears here.
          </>
        }
        needsAttentionOnly={needsAttentionOnly}
        onToggleNeedsAttentionOnly={onToggleNeedsAttentionOnly}
        filteredToZeroDescription="Every configured data source is healthy or has never synced."
        visibleCount={visibleConnectors.length}
        hasNextPage={hasNextPage}
        onNextPage={onNextPage}
      >
        <Table>
          <TableHead>
            <TableRow>
              <SortableHeader label="Instance" column="connectorInstance" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
              <SortableHeader label="Container" column="containerKey" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
              <SortableHeader label="Status" column="status" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
              <SortableHeader label="Last synced" column="lastIncrementalAt" activeColumn={sortColumn} direction={sortDirection} onSort={onSort} />
              <TableCellHead>Last error</TableCellHead>
              {isAdmin ? <TableCellHead align="end">Actions</TableCellHead> : null}
            </TableRow>
          </TableHead>
          {visibleConnectors.map((row) => (
            <ConnectorRow
              key={connectorRowKey(row.connectorInstance, row.containerKey)}
              row={row}
              isAdmin={isAdmin}
              retryState={retryRowState[connectorRowKey(row.connectorInstance, row.containerKey)]}
              onRetryConnectorSync={onRetryConnectorSync}
              onOpenClearQuarantine={onOpenClearQuarantine}
            />
          ))}
        </Table>
      </ConnectorHealthSection>

      <ConnectorHealthSection
        heading="Webhook connectors"
        loading={webhookLoading}
        loadingLabel="Loading webhook connector health"
        error={webhookError}
        onRetry={onWebhookRetry}
        allCount={allWebhookContainersCount}
        zeroConfiguredTitle="No webhook connectors configured"
        zeroConfiguredDescription={
          <>
            Webhook containers are created via the management plane (Zapier, Make, or a custom script). Once one is
            set up for this tenant, its delivery health appears here.
          </>
        }
        needsAttentionOnly={webhookNeedsAttentionOnly}
        onToggleNeedsAttentionOnly={onToggleWebhookNeedsAttentionOnly}
        filteredToZeroDescription="Every configured webhook connector is healthy."
        visibleCount={visibleWebhookContainers.length}
        hasNextPage={hasWebhookNextPage}
        onNextPage={onWebhookNextPage}
      >
        <Table>
          <TableHead>
            <TableRow>
              <SortableHeader label="Name" column="name" activeColumn={webhookSortColumn} direction={webhookSortDirection} onSort={onWebhookSort} />
              <SortableHeader label="Status" column="status" activeColumn={webhookSortColumn} direction={webhookSortDirection} onSort={onWebhookSort} />
              <SortableHeader
                label="Last received"
                column="lastReceivedAt"
                activeColumn={webhookSortColumn}
                direction={webhookSortDirection}
                onSort={onWebhookSort}
              />
              <TableCellHead>Last delivered</TableCellHead>
              <SortableHeader
                label="Parked events"
                column="parkedCount"
                activeColumn={webhookSortColumn}
                direction={webhookSortDirection}
                onSort={onWebhookSort}
              />
              <TableCellHead>Last error</TableCellHead>
              {isAdmin ? <TableCellHead align="end">Actions</TableCellHead> : null}
            </TableRow>
          </TableHead>
          {visibleWebhookContainers.map((row) => (
            <WebhookConnectorRow
              key={row.containerId}
              row={row}
              isAdmin={isAdmin}
              redeliverState={webhookRedeliverRowState[row.containerId]}
              onRedeliverParkedEvents={onRedeliverParkedEvents}
            />
          ))}
        </Table>
      </ConnectorHealthSection>

      {quarantineTarget ? (
        <ClearQuarantineConfirmModal
          target={quarantineTarget}
          submitting={quarantineSubmitting}
          error={quarantineError}
          onCancel={onCloseClearQuarantine}
          onConfirm={onConfirmClearQuarantine}
        />
      ) : null}

      {toast ? (
        <div aria-live="polite" className="fixed bottom-md right-md">
          <Toast tone="success" role="status">
            <ToastTitle>{toast}</ToastTitle>
          </Toast>
        </div>
      ) : null}
    </Stack>
  );
}

interface ConnectorRowProps {
  row: ConnectorHealthSummaryDto;
  isAdmin: boolean;
  retryState: ConnectorRetryRowState | undefined;
  onRetryConnectorSync: (row: ConnectorHealthSummaryDto) => void;
  onOpenClearQuarantine: (row: ConnectorHealthSummaryDto) => void;
}

/** One "Data sources" row, split out of `ConnectorsPanel` so its per-row
 * remediation-action branching doesn't add to the parent's complexity. */
function ConnectorRow({ row, isAdmin, retryState, onRetryConnectorSync, onOpenClearQuarantine }: ConnectorRowProps) {
  return (
    <TableRow data-testid={`connector-row-${row.connectorInstance}-${row.containerKey}`}>
      <TableCell>{row.connectorInstance}</TableCell>
      <TableCell>{row.containerKey}</TableCell>
      <TableCell>
        <Badge tone={STATUS_BADGE[row.status].tone}>{STATUS_BADGE[row.status].label}</Badge>
      </TableCell>
      <TableCell>{row.lastIncrementalAt === null ? "—" : formatDateTime(row.lastIncrementalAt)}</TableCell>
      <TableCell>
        {row.lastError ? (
          <span className="block max-w-xs truncate" title={row.lastError}>
            {row.lastError}
          </span>
        ) : (
          "—"
        )}
      </TableCell>
      {isAdmin ? (
        <TableCell align="end">
          <Stack gap="2xs">
            <Stack gap="2xs" className="flex-row flex-wrap justify-end">
              <Button
                intent="ghost"
                aria-label={`Retry sync now for ${row.connectorInstance} ${row.containerKey}`}
                disabled={retryState?.submitting}
                onClick={() => onRetryConnectorSync(row)}
              >
                {retryState?.submitting ? "Requesting…" : "Retry sync now"}
              </Button>
              {row.quarantined ? (
                <Button
                  intent="ghost"
                  aria-label={`Clear quarantine for ${row.connectorInstance} ${row.containerKey}`}
                  onClick={() => onOpenClearQuarantine(row)}
                >
                  Clear quarantine
                </Button>
              ) : null}
            </Stack>
            {retryState?.requestedAt ? (
              <Text size="xs" tone="muted">
                Retry requested at {formatTime(retryState.requestedAt)}
              </Text>
            ) : null}
            {retryState?.error ? (
              <Text size="xs" role="alert">
                {retryState.error}
              </Text>
            ) : null}
          </Stack>
        </TableCell>
      ) : null}
    </TableRow>
  );
}

interface WebhookConnectorRowProps {
  row: WebhookContainerHealthSummaryDto;
  isAdmin: boolean;
  redeliverState: WebhookRedeliverRowState | undefined;
  onRedeliverParkedEvents: (row: WebhookContainerHealthSummaryDto) => void;
}

/** One "Webhook connectors" row, split out of `ConnectorsPanel` so its
 * per-row remediation-action branching doesn't add to the parent's
 * complexity. */
function WebhookConnectorRow({ row, isAdmin, redeliverState, onRedeliverParkedEvents }: WebhookConnectorRowProps) {
  const badge = WEBHOOK_STATUS_BADGE[deriveWebhookBadgeStatus(row)];
  return (
    <TableRow data-testid={`webhook-row-${row.containerId}`}>
      <TableCell>{row.name}</TableCell>
      <TableCell>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </TableCell>
      <TableCell>{row.lastReceivedAt === null ? "—" : formatDateTime(row.lastReceivedAt)}</TableCell>
      <TableCell>{row.lastDeliveredAt === null ? "—" : formatDateTime(row.lastDeliveredAt)}</TableCell>
      <TableCell>{row.parkedCount}</TableCell>
      <TableCell>
        {row.lastError ? (
          <span className="block max-w-xs truncate" title={row.lastError}>
            {row.lastError}
          </span>
        ) : (
          "—"
        )}
      </TableCell>
      {isAdmin ? (
        <TableCell align="end">
          <Stack gap="2xs">
            <Stack gap="2xs" className="flex-row flex-wrap justify-end">
              <Button
                intent="ghost"
                aria-label={`Redeliver parked events for ${row.name}`}
                disabled={redeliverState?.submitting}
                onClick={() => onRedeliverParkedEvents(row)}
              >
                {redeliverState?.submitting ? "Requesting…" : "Redeliver parked events"}
              </Button>
            </Stack>
            {redeliverState?.requestedAt ? (
              <Text size="xs" tone="muted">
                Redelivery requested at {formatTime(redeliverState.requestedAt)}
              </Text>
            ) : null}
            {redeliverState?.error ? (
              <Text size="xs" role="alert">
                {redeliverState.error}
              </Text>
            ) : null}
          </Stack>
        </TableCell>
      ) : null}
    </TableRow>
  );
}

interface ClearQuarantineConfirmModalProps {
  target: ConnectorHealthSummaryDto;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/** The "Clear quarantine" confirm Modal (Decision 3/UX & Design →
 * Accessibility) — composed the same way `ConflictsPanel`'s own
 * dismiss/revert `ConflictActionModal` is, but with its own LOCAL focus-trap
 * (Tab/Shift+Tab cycles stay inside the dialog while open) and focus-return
 * (focus moves back to the triggering row's button on close — confirm,
 * cancel, or Escape) wired in via `useModalFocusTrap` below. `@knowhow/ui`'s
 * `Modal` provides neither today (this file's own header comment), and this
 * is this feature's own behavior to prove, not the shared component's. */
function ClearQuarantineConfirmModal({ target, submitting, error, onCancel, onConfirm }: ClearQuarantineConfirmModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onCancel);

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="clear-quarantine-title">
        {/* `ModalPanel` (packages/ui) is a plain `ComponentPropsWithoutRef<"div">`
         * function component — it does not accept a `ref` prop, so the
         * focus-trap boundary is this wrapping `<div>` instead, immediately
         * inside it. Functionally identical (this div's subtree IS the
         * panel's entire visible content), and avoids reaching past
         * `packages/ui`'s own component API. */}
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id="clear-quarantine-title">
              Clear quarantine
            </Heading>
          </ModalHeader>
          <ModalBody>
            <Stack gap="md">
              <Text tone="muted">
                This resets {target.connectorInstance}/{target.containerKey}&rsquo;s failure tracking and allows it
                to be scheduled again. Its cursor is left untouched — no full re-fetch is forced.
              </Text>
              {error ? (
                <Alert tone="danger" role="alert">
                  <Stack gap="2xs">
                    <Text>{error}</Text>
                    <Button type="button" intent="secondary" onClick={onConfirm}>
                      Retry
                    </Button>
                  </Stack>
                </Alert>
              ) : null}
            </Stack>
            <ModalFooter>
              <Button type="button" intent="ghost" onClick={onCancel}>
                Cancel
              </Button>
              <Button type="button" intent="primary" disabled={submitting} onClick={onConfirm}>
                {submitting ? "Clearing…" : "Confirm clear quarantine"}
              </Button>
            </ModalFooter>
          </ModalBody>
        </div>
      </ModalPanel>
    </Modal>
  );
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Local focus-trap + focus-return for exactly this feature's one Modal
 * usage (UX & Design → Accessibility) — NOT a `packages/ui` change. On
 * mount: remembers the element that had focus (the triggering row's
 * button), moves focus to the Modal's first focusable element. While
 * mounted: Tab/Shift+Tab cycles stay inside the panel; Escape invokes
 * `onEscape` (the same as Cancel). On unmount (confirm, cancel, or Escape —
 * every path that removes this Modal from the tree): returns focus to the
 * remembered triggering element. */
function useModalFocusTrap(panelRef: RefObject<HTMLElement | null>, onEscape: () => void): void {
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;

    function focusableElements(): HTMLElement[] {
      if (!panel) return [];
      return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    }

    focusableElements()[0]?.focus();

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscape();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const elements = focusableElements();
      if (elements.length === 0) {
        return;
      }
      const first = elements[0]!;
      const last = elements[elements.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel?.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel?.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previouslyFocused?.focus();
    };
    // Runs once per mount/unmount of the Modal that owns this hook — the
    // Modal itself is only ever mounted while `quarantineTarget` is set
    // (conditionally rendered by the parent), so there is no "same
    // instance, target changed" case to react to.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
