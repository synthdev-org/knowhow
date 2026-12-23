// docs/specs/spec-connector-health.md Decision 5's "needs attention"
// predicates — the SINGLE source of truth for both families, imported by
// every screen that needs to answer "does this row need attention": the
// pull-connector and webhook sections of `ConnectorsPanel`/`ConnectorsScreen`
// (the filter itself, plus `ConnectorsPanel`'s own Badge-tone derivation) and
// `DashboardScreen`'s summary count. Previously each of those three files
// carried its own copy of both predicates — correct on the day each copy was
// written, but a real drift risk: a future revision to Decision 5's
// definition updated in only one or two copies would leave the dashboard
// summary count and the Connectors screen's own filter silently disagreeing
// about which containers need attention.

import type { ActivitySyncDto, ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

import { formatDateTime } from "../../lib/format-date.js";

/** A pull-connector container needs attention if its derived `status` is
 * `quarantined` or `recent_error`. `never_synced` is deliberately excluded
 * (UX & Design → Flows: "never-synced ≠ quarantined ≠ errored"). */
export function connectorNeedsAttention(row: ConnectorHealthSummaryDto): boolean {
  return row.status === "quarantined" || row.status === "recent_error";
}

/** A webhook container needs attention if it has any parked events or a
 * non-null `lastError` — Decision 5, verbatim: `parkedCount > 0 OR
 * lastError IS NOT NULL`. */
export function webhookNeedsAttention(row: WebhookContainerHealthSummaryDto): boolean {
  return row.parkedCount > 0 || row.lastError !== null;
}

// --- Diagnostics extensions (spec-connector-health.md amendment, "Diagnostic
// detail"). Everything below DERIVES from `connectorNeedsAttention` above so
// the predicate stays the one place that decides "needs attention"; these
// only say WHY and what happens next.

export type ConnectorAttentionKind = "quarantined" | "failed_run" | "completed_with_errors";

/** Why a row needs attention, or `null` when it does not. A legacy row with an
 * error but no `lastRunOutcome` reads as a failed run (backend contract). */
export function connectorAttentionKind(row: ConnectorHealthSummaryDto): ConnectorAttentionKind | null {
  if (!connectorNeedsAttention(row)) return null;
  if (row.status === "quarantined") return "quarantined";
  return row.lastRunOutcome === "completed_with_errors" ? "completed_with_errors" : "failed_run";
}

export const ATTENTION_LABEL: Record<ConnectorAttentionKind, string> = {
  failed_run: "Failed run",
  completed_with_errors: "Completed with errors",
  quarantined: "Quarantined",
};

export function attentionLabel(kind: ConnectorAttentionKind): string {
  // eslint-disable-next-line security/detect-object-injection -- `kind` is a closed three-literal union, never user input
  return ATTENTION_LABEL[kind];
}

export interface ConnectorNextStep {
  /** True only when nothing will happen until a person acts. */
  needsPerson: boolean;
  sentence: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One plain sentence: does it retry on its own, or does it need the admin. */
export function connectorNextStep(row: ConnectorHealthSummaryDto): ConnectorNextStep {
  if (row.status === "never_synced") {
    return {
      needsPerson: false,
      sentence:
        row.consecutiveFailures > 0
          ? `First sync has not completed (${plural(row.consecutiveFailures, "earlier attempt")} failed).`
          : "Waiting for its first sync.",
    };
  }
  const kind = connectorAttentionKind(row);
  if (kind === null) return { needsPerson: false, sentence: "" };
  if (kind === "quarantined") {
    return {
      needsPerson: true,
      sentence: `Stopped after ${plural(row.consecutiveFailures, "failed attempt")}. It will not run again until an admin clears the quarantine.`,
    };
  }
  const retry = row.nextAttemptAt ? `Retrying automatically around ${formatDateTime(row.nextAttemptAt)} UTC.` : "Retrying automatically.";
  const lead = kind === "completed_with_errors" ? `The run finished, but ${plural(row.lastRunDocumentsFailed, "document")} failed. ` : "";
  return { needsPerson: false, sentence: lead + retry };
}

/** Quiet for this long with a run still open = "stalled" (spec amendment A6). */
export const STALLED_AFTER_MS = 5 * 60_000;

/** Seconds since the last sign of life, measured against the SERVER's clock
 * (`generatedAt`) so a skewed browser clock cannot fake a stall. */
export function secondsSinceProgress(sync: ActivitySyncDto, generatedAt: string): number {
  return Math.max(0, Math.floor((Date.parse(generatedAt) - Date.parse(sync.lastProgressAt)) / 1000));
}

export function isSyncStalled(sync: ActivitySyncDto, generatedAt: string): boolean {
  return secondsSinceProgress(sync, generatedAt) * 1000 > STALLED_AFTER_MS;
}
