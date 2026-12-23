// Plain-text diagnostics report for "Copy diagnostics" — what an admin pastes
// into a ticket. Built from data the sheet already shows; no secrets (the
// DTO's lastError is already sanitized server-side).
import type { ConnectorHealthSummaryDto, FailingDocumentDto } from "@knowhow/accounts/http-contract";

import { attentionLabel, connectorAttentionKind, connectorNextStep } from "./connector-health-rules.js";

type FailingDocs = { documents: FailingDocumentDto[]; total: number } | null;

function failingDocumentLines(docs: FailingDocs): string[] {
  if (docs === null) return ["Failing documents: not loaded"];
  const lines = [`Failing documents: ${docs.total}`];
  for (const d of docs.documents) lines.push(`- ${d.sourceId}${d.title ? ` (${d.title})` : ""} at ${d.lastAttemptedAt}: ${d.lastError ?? "no message"}`);
  if (docs.total > docs.documents.length) lines.push(`- and ${docs.total - docs.documents.length} more`);
  return lines;
}

export function buildDiagnosticsReport(row: ConnectorHealthSummaryDto, docs: FailingDocs, generatedAt: string): string {
  const kind = connectorAttentionKind(row);
  const lines = [
    `Connector: ${row.connectorInstance} / ${row.containerKey}`,
    `Status: ${kind ? attentionLabel(kind) : row.status}`,
    `Next step: ${connectorNextStep(row).sentence || "none"}`,
    `Consecutive failures: ${row.consecutiveFailures}`,
    `Last synced: ${row.lastIncrementalAt ?? "never"}`,
    `Next attempt: ${row.nextAttemptAt ?? "none scheduled"}`,
    `Last run: ${row.lastRunDocumentsDelivered} documents delivered, ${row.lastRunDocumentsFailed} failed`,
    `Error class: ${row.errorClass ?? "none"}`,
    `Last error: ${row.lastError ?? "none"}`,
  ];
  lines.push(...failingDocumentLines(docs));
  lines.push(`Generated: ${generatedAt}`);
  return lines.join("\n");
}
