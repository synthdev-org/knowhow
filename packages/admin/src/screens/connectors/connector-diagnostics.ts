// Plain-text diagnostics report for "Copy diagnostics" — what an admin pastes
// into a ticket. Built from data the sheet already shows; no secrets (the
// DTO's lastError is already sanitized server-side).
import type { ConnectorHealthSummaryDto, FailingDocumentDto } from "@knowhow/accounts/http-contract";

import { ATTENTION_LABEL, connectorAttentionKind, connectorNextStep } from "./connector-health-rules.js";

export function buildDiagnosticsReport(row: ConnectorHealthSummaryDto, docs: { documents: FailingDocumentDto[]; total: number } | null, generatedAt: string): string {
  const kind = connectorAttentionKind(row);
  const lines = [
    `Connector: ${row.connectorInstance} / ${row.containerKey}`,
    `Status: ${kind ? ATTENTION_LABEL[kind] : row.status}`,
    `Next step: ${connectorNextStep(row).sentence || "none"}`,
    `Consecutive failures: ${row.consecutiveFailures}`,
    `Last synced: ${row.lastIncrementalAt ?? "never"}`,
    `Next attempt: ${row.nextAttemptAt ?? "none scheduled"}`,
    `Last run: ${row.lastRunDocumentsDelivered} documents delivered, ${row.lastRunDocumentsFailed} failed`,
    `Error class: ${row.errorClass ?? "none"}`,
    `Last error: ${row.lastError ?? "none"}`,
  ];
  if (docs === null) lines.push("Failing documents: not loaded");
  else {
    lines.push(`Failing documents: ${docs.total}`);
    for (const d of docs.documents) lines.push(`- ${d.sourceId}${d.title ? ` (${d.title})` : ""} at ${d.lastAttemptedAt}: ${d.lastError ?? "no message"}`);
    if (docs.total > docs.documents.length) lines.push(`- and ${docs.total - docs.documents.length} more`);
  }
  lines.push(`Generated: ${generatedAt}`);
  return lines.join("\n");
}
