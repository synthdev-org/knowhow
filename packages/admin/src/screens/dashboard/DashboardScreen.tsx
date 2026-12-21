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
import { ATTENTION_LABEL, connectorAttentionKind, connectorNeedsAttention, connectorNextStep, webhookNeedsAttention } from "../connectors/connector-health-rules.js";
import { ATTENTION_ICON, StatusIcon } from "../../lib/status-icon.js";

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

export function DashboardScreen({ apiDeps = {} }: DashboardScreenProps) {
  const [connectors, setConnectors] = useState<ConnectorHealthSummaryDto[] | null>(null);
  const [connectorsLoading, setConnectorsLoading] = useState(true);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);

  const [webhookContainers, setWebhookContainers] = useState<WebhookContainerHealthSummaryDto[] | null>(null);
  const [webhookLoading, setWebhookLoading] = useState(true);
  const [webhookError, setWebhookError] = useState<string | null>(null);

  // Sticky "has this family ever produced a result" flags — set once on the
  // first settle and never reset, so a later per-family Retry (which clears
  // that family's error the instant it starts, before new data/error
  // arrives) can't be mistaken for "still on the initial load" (see
  // initialLoading below).
  const [connectorsEverSettled, setConnectorsEverSettled] = useState(false);
  const [webhookEverSettled, setWebhookEverSettled] = useState(false);

  const loadConnectors = useCallback(async () => {
    setConnectorsLoading(true);
    setConnectorsError(null);
    try {
      const response = await getConnectorHealth(apiDeps);
      setConnectors(response.connectorHealth);
    } catch (cause) {
      setConnectorsError(describeApiError(cause));
    } finally {
      setConnectorsLoading(false);
      setConnectorsEverSettled(true);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see ConflictsScreen/ConnectorsScreen's
    // identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadWebhookContainers = useCallback(async () => {
    setWebhookLoading(true);
    setWebhookError(null);
    try {
      const response = await getWebhookHealth(apiDeps);
      setWebhookContainers(response.webhookHealth);
    } catch (cause) {
      setWebhookError(describeApiError(cause));
    } finally {
      setWebhookLoading(false);
      setWebhookEverSettled(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Two independent fetches, never combined into one request — a failure
    // in one family must never block the other (see header comment).
    loadConnectors();
    loadWebhookContainers();
  }, [loadConnectors, loadWebhookContainers]);

  // The full-page skeleton is only for the one-time initial load — a later
  // per-family Retry must never blank out the other family's already-loaded
  // Stat by reverting to it (bug fixed here: `loading` used to be
  // `connectorsLoading || webhookLoading`, so retrying just the failed
  // family re-triggered the full-page skeleton and hid the succeeding
  // family's real count for the duration of that retry).
  const initialLoading = !connectorsEverSettled || !webhookEverSettled;

  const bothFailed = !initialLoading && !connectorsLoading && !webhookLoading && connectorsError !== null && webhookError !== null;

  function handleRetryBoth(): void {
    loadConnectors();
    loadWebhookContainers();
  }

  const pullCount = connectors?.filter(connectorNeedsAttention).length ?? 0;
  const webhookCount = webhookContainers?.filter(webhookNeedsAttention).length ?? 0;
  const bothSucceeded = !initialLoading && !connectorsLoading && !webhookLoading && connectorsError === null && webhookError === null;
  const totalCount = pullCount + webhookCount;
  const totalSummary = `${totalCount} connector${totalCount === 1 ? "" : "s"} ${totalCount === 1 ? "needs" : "need"} attention`;

  const attentionPull = connectors?.filter(connectorNeedsAttention) ?? [];
  const attentionWebhook = webhookContainers?.filter(webhookNeedsAttention) ?? [];

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Heading size="xl" as="h1">
        Dashboard
      </Heading>

      <ActivityPanel apiDeps={apiDeps} />

      {initialLoading ? (
        <Stack gap="xs" aria-label="Loading dashboard summary">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="h-10 w-48" />
        </Stack>
      ) : null}

      {bothFailed ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>Unable to load the connector health summary.</Text>
            <Button intent="secondary" onClick={handleRetryBoth}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {!initialLoading && !bothFailed ? (
        <Stack gap="md">
          {bothSucceeded ? (
            <Stat>
              <StatLabel>Needs attention</StatLabel>
              <StatValue>{totalSummary}</StatValue>
            </Stat>
          ) : null}

          {attentionPull.length + attentionWebhook.length > 0 ? (
            <Stack gap="xs" role="region" aria-labelledby="attention-heading">
              <Heading size="lg" as="h2" id="attention-heading">
                Connectors needing attention
              </Heading>
              <ul className="m-0 p-0 list-none flex flex-col gap-xs">
                {attentionPull.map((row) => {
                  const kind = connectorAttentionKind(row)!;
                  const next = connectorNextStep(row);
                  return (
                    <li key={`${row.connectorInstance}/${row.containerKey}`} className="flex flex-wrap items-center gap-xs">
                      <span className="font-medium break-words">
                        {row.connectorInstance} / {row.containerKey}
                      </span>
                      <Badge tone={kind === "quarantined" ? "danger" : "warning"}>
                        <StatusIcon kind={ATTENTION_ICON[kind]} />
                        {ATTENTION_LABEL[kind]}
                      </Badge>
                      <Text size="sm" tone="muted">
                        {row.consecutiveFailures} failed {row.consecutiveFailures === 1 ? "attempt" : "attempts"} ·{" "}
                        {next.needsPerson ? "Needs you" : "Retrying automatically"}
                      </Text>
                      <a className="underline" href="/admin/connectors" aria-label={`View details for ${row.connectorInstance} / ${row.containerKey}`}>
                        View details
                      </a>
                    </li>
                  );
                })}
                {attentionWebhook.map((row) => (
                  <li key={row.containerId} className="flex flex-wrap items-center gap-xs">
                    <span className="font-medium break-words">{row.name}</span>
                    <Badge tone={row.parkedCount > 0 ? "danger" : "warning"}>
                      <StatusIcon kind={row.parkedCount > 0 ? "error" : "warning"} />
                      {row.parkedCount > 0 ? "Events parked" : "Recent error"}
                    </Badge>
                    <Text size="sm" tone="muted">
                      Webhook · {row.parkedCount > 0 ? "Needs you" : "Retrying automatically"}
                    </Text>
                    <a className="underline" href="/admin/connectors" aria-label={`View details for ${row.name}`}>
                      View details
                    </a>
                  </li>
                ))}
              </ul>
            </Stack>
          ) : null}

          <Row gap="lg" align="start">
            {connectorsLoading ? (
              <Skeleton aria-label="Reloading pull connector health" className="h-10 w-32" />
            ) : connectorsError ? (
              <Alert tone="danger" role="alert">
                <Stack gap="2xs">
                  <Text>Pull connectors: unable to load — {connectorsError}</Text>
                  <Button intent="secondary" onClick={() => loadConnectors()}>
                    Retry
                  </Button>
                </Stack>
              </Alert>
            ) : (
              <Stat>
                <StatLabel>Pull connectors</StatLabel>
                <StatValue>{pullCount}</StatValue>
              </Stat>
            )}

            {webhookLoading ? (
              <Skeleton aria-label="Reloading webhook connector health" className="h-10 w-32" />
            ) : webhookError ? (
              <Alert tone="danger" role="alert">
                <Stack gap="2xs">
                  <Text>Webhook connectors: unable to load — {webhookError}</Text>
                  <Button intent="secondary" onClick={() => loadWebhookContainers()}>
                    Retry
                  </Button>
                </Stack>
              </Alert>
            ) : (
              <Stat>
                <StatLabel>Webhook connectors</StatLabel>
                <StatValue>{webhookCount}</StatValue>
              </Stat>
            )}
          </Row>
        </Stack>
      ) : null}
    </Stack>
  );
}
