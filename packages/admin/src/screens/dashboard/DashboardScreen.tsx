// The `/admin` dashboard summary (docs/specs/spec-connector-health.md
// Decision 5, plan-deliver-connector-health.md WP4 — PRD Build Unit 4).
//
// No new backend port or use case: the PRD's own acceptance criterion
// requires this be "computed from Units 2 and 3's data without a separate
// read path." This screen issues the SAME two reads `ConnectorsScreen`
// already issues (`GET /connectors/health`, `GET /connectors/webhook-health`
// — via `getConnectorHealth`/`getWebhookHealth`), as two independent `load()`
// calls mirroring `ConflictsScreen`'s fetch pattern — NEVER combined into one
// request, so a failure in one family never blocks the other (UX & Design →
// Flows' partial-failure principle) — and derives each family's "needs
// attention" count client-side by applying Decision 5's exact predicate over
// the already-fetched `ConnectorHealthSummaryDto[]`/
// `WebhookContainerHealthSummaryDto[]`.
//
// Rendering states:
//   - Both fetches in flight: a single loading Skeleton.
//   - Both fetches failed: one top-level `Alert tone="danger"` + a single
//     "Retry" button that re-issues BOTH requests — matching every other
//     screen's initial-load-failure pattern (LicenseStatusPanel/
//     ConflictsPanel), no auto-retry.
//   - Exactly one family failed: the succeeding family's real count still
//     renders (as a `Stat`) plus an inline `Alert` scoped to just the failed
//     family with its own "Retry" that re-issues only that family's request
//     — never substituting zero for the failed side, never blocking the
//     succeeding family's real count (Decision 5 / UX & Design → Flows,
//     "Pull connectors: 1 needs attention · Webhook connectors: unable to
//     load — Retry").
//   - Both succeeded: a combined "Needs attention" total `Stat` plus the
//     pull-count/webhook-count breakdown, per Decision 5 — the breakdown is
//     always shown alongside the total, never a single conflated number that
//     hides which family has the problem.
import { useCallback, useEffect, useState } from "react";

import type { ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";
import { Alert, Badge, Button, Heading, Row, Skeleton, Stack, Stat, StatLabel, StatValue, Text } from "@knowhow/ui";

import { getConnectorHealth, getWebhookHealth, type ApiClientDeps } from "../../api/client";
import { connectorAttentionKind, connectorNeedsAttention, connectorNextStep, webhookNeedsAttention } from "../connectors/connector-health-rules.js";
import { StatusIcon } from "../../lib/status-icon.js";
import { AttentionBadge } from "../connectors/AttentionBadge.js";

import { ActivityPanel } from "./ActivityPanel.js";
import { describeApiError } from "../../lib/describe-api-error.js";

/** Maps a rejected api-client call to the message this screen renders — same
 * §3.6-style status rows the members/license/conflicts/connectors screens
 * establish. */
export interface DashboardScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

interface FamilyState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  settled: boolean;
  reload: () => void;
}

/** One independent health fetch; `settled` is sticky so a later Retry is not mistaken for the initial load. */
function useFamilyLoad<T>(fetcher: () => Promise<T>): FamilyState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState(false);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    fetcher()
      .then(setData, (cause: unknown) => {
        setError(describeApiError(cause));
      })
      .finally(() => {
        setLoading(false);
        setSettled(true);
      });
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see ConflictsScreen/ConnectorsScreen's
    // identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { data, loading, error, settled, reload };
}

interface FamilyStatProps {
  label: string;
  loadingLabel: string;
  count: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

function FamilyStat({ label, loadingLabel, count, loading, error, onRetry }: FamilyStatProps) {
  if (loading) return <Skeleton aria-label={loadingLabel} className="h-10 w-32" />;
  if (error) {
    return (
      <Alert tone="danger" role="alert">
        <Stack gap="2xs">
          <Text>
            {label}: unable to load — {error}
          </Text>
          <Button intent="secondary" onClick={onRetry}>
            Retry
          </Button>
        </Stack>
      </Alert>
    );
  }
  return (
    <Stat>
      <StatLabel>{label}</StatLabel>
      <StatValue>{count}</StatValue>
    </Stat>
  );
}

interface AttentionPullRow {
  row: ConnectorHealthSummaryDto;
  kind: NonNullable<ReturnType<typeof connectorAttentionKind>>;
}

function PullAttentionItem({ row, kind }: AttentionPullRow) {
  const next = connectorNextStep(row);
  const label = `${row.connectorInstance} / ${row.containerKey}`;
  return (
    <li className="flex flex-wrap items-center gap-xs">
      <span className="font-medium break-words">{label}</span>
      <AttentionBadge kind={kind} />
      <Text size="sm" tone="muted">
        {row.consecutiveFailures} failed {row.consecutiveFailures === 1 ? "attempt" : "attempts"} ·{" "}
        {next.needsPerson ? "Needs you" : "Retrying automatically"}
      </Text>
      <a className="underline" href="/admin/connectors" aria-label={`View details for ${label}`}>
        View details
      </a>
    </li>
  );
}

function WebhookAttentionItem({ row }: { row: WebhookContainerHealthSummaryDto }) {
  const parked = row.parkedCount > 0;
  return (
    <li className="flex flex-wrap items-center gap-xs">
      <span className="font-medium break-words">{row.name}</span>
      <Badge tone={parked ? "danger" : "warning"}>
        <StatusIcon kind={parked ? "error" : "warning"} />
        {parked ? "Events parked" : "Recent error"}
      </Badge>
      <Text size="sm" tone="muted">
        Webhook · {parked ? "Needs you" : "Retrying automatically"}
      </Text>
      <a className="underline" href="/admin/connectors" aria-label={`View details for ${row.name}`}>
        View details
      </a>
    </li>
  );
}

interface AttentionListProps {
  pull: AttentionPullRow[];
  webhook: WebhookContainerHealthSummaryDto[];
}

function AttentionList({ pull, webhook }: AttentionListProps) {
  if (pull.length + webhook.length === 0) return null;
  return (
    <Stack gap="xs" role="region" aria-labelledby="attention-heading">
      <Heading size="lg" as="h2" id="attention-heading">
        Connectors needing attention
      </Heading>
      <ul className="m-0 p-0 list-none flex flex-col gap-xs">
        {pull.map(({ row, kind }) => (
          <PullAttentionItem key={`${row.connectorInstance}/${row.containerKey}`} row={row} kind={kind} />
        ))}
        {webhook.map((row) => (
          <WebhookAttentionItem key={row.containerId} row={row} />
        ))}
      </ul>
    </Stack>
  );
}

function summarizeAttention(pullCount: number, webhookCount: number): string {
  const total = pullCount + webhookCount;
  return `${total} connector${total === 1 ? "" : "s"} ${total === 1 ? "needs" : "need"} attention`;
}

function deriveSummary(pull: FamilyState<ConnectorHealthSummaryDto[]>, webhook: FamilyState<WebhookContainerHealthSummaryDto[]>) {
  const initialLoading = !pull.settled || !webhook.settled;
  const idle = !initialLoading && !pull.loading && !webhook.loading;
  const pullRows = pull.data ?? [];
  const attentionPull = pullRows.flatMap((row) => {
    const kind = connectorAttentionKind(row);
    return kind ? [{ row, kind }] : [];
  });
  const attentionWebhook = (webhook.data ?? []).filter(webhookNeedsAttention);
  const pullCount = pullRows.filter(connectorNeedsAttention).length;
  return {
    initialLoading,
    bothFailed: idle && pull.error !== null && webhook.error !== null,
    bothSucceeded: idle && pull.error === null && webhook.error === null,
    attentionPull,
    attentionWebhook,
    pullCount,
    totalSummary: summarizeAttention(pullCount, attentionWebhook.length),
  };
}

function BothFailedAlert({ onRetry }: { onRetry: () => void }) {
  return (
    <Alert tone="danger" role="alert">
      <Stack gap="2xs">
        <Text>Unable to load the connector health summary.</Text>
        <Button intent="secondary" onClick={onRetry}>
          Retry
        </Button>
      </Stack>
    </Alert>
  );
}

export function DashboardScreen({ apiDeps = {} }: DashboardScreenProps) {
  const pullFamily = useFamilyLoad(async () => (await getConnectorHealth(apiDeps)).connectorHealth);
  const webhookFamily = useFamilyLoad(async () => (await getWebhookHealth(apiDeps)).webhookHealth);
  const { reload: reloadPull } = pullFamily;
  const { reload: reloadWebhook } = webhookFamily;

  useEffect(() => {
    // Two independent fetches, never combined into one request — a failure
    // in one family must never block the other (see header comment).
    reloadPull();
    reloadWebhook();
  }, [reloadPull, reloadWebhook]);

  // The full-page skeleton is only for the one-time initial load — a later
  // per-family Retry must never blank out the other family's loaded Stat.
  const sum = deriveSummary(pullFamily, webhookFamily);
  const webhookCount = sum.attentionWebhook.length;

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Dashboard
      </Heading>

      <ActivityPanel apiDeps={apiDeps} />

      {sum.initialLoading ? (
        <Stack gap="xs" aria-label="Loading dashboard summary">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="h-10 w-48" />
        </Stack>
      ) : null}

      {sum.bothFailed ? (
        <BothFailedAlert
          onRetry={() => {
            reloadPull();
            reloadWebhook();
          }}
        />
      ) : null}

      {!sum.initialLoading && !sum.bothFailed ? (
        <Stack gap="md">
          {sum.bothSucceeded ? (
            <Stat>
              <StatLabel>Needs attention</StatLabel>
              <StatValue>{sum.totalSummary}</StatValue>
            </Stat>
          ) : null}

          <AttentionList pull={sum.attentionPull} webhook={sum.attentionWebhook} />

          <Row gap="lg" align="start">
            <FamilyStat label="Pull connectors" loadingLabel="Reloading pull connector health" count={sum.pullCount} loading={pullFamily.loading} error={pullFamily.error} onRetry={reloadPull} />
            <FamilyStat label="Webhook connectors" loadingLabel="Reloading webhook connector health" count={webhookCount} loading={webhookFamily.loading} error={webhookFamily.error} onRetry={reloadWebhook} />
          </Row>
        </Stack>
      ) : null}
    </Stack>
  );
}
