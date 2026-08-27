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

import type { ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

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
