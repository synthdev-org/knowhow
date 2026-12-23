import { describe, expect, it } from "vitest";

import type { ConnectorHealthSummaryDto } from "@knowhow/accounts/http-contract";

import { buildDiagnosticsReport } from "./connector-diagnostics";

const row: ConnectorHealthSummaryDto = {
  connectorInstance: "acme",
  containerKey: "ARCH",
  status: "recent_error",
  cursor: null,
  lastIncrementalAt: "2026-08-01T00:00:00.000Z",
  lastSweepAt: null,
  lastError: "acme:page-1: Entity failed to be updated: 3",
  consecutiveFailures: 2,
  quarantined: false,
  nextAttemptAt: null,
  lastRunDocumentsDelivered: 400,
  lastRunDocumentsFailed: 12,
  lastRunOutcome: "completed_with_errors",
  errorClass: "transient",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

describe("buildDiagnosticsReport", () => {
  it("lists counts, the raw error and the shown failing documents with an 'and N more' tail", () => {
    const docs = { total: 12, documents: [{ sourceId: "acme:page-1", title: "Intro", lastAttemptedAt: "2026-08-01T00:00:00.000Z", lastError: "boom", errorClass: "transient" as const }] };
    const text = buildDiagnosticsReport(row, docs, "2026-08-02T00:00:00.000Z");
    expect(text).toContain("Connector: acme / ARCH");
    expect(text).toContain("Status: Completed with errors");
    expect(text).toContain("Last run: 400 documents delivered, 12 failed");
    expect(text).toContain("Last error: acme:page-1: Entity failed to be updated: 3");
    expect(text).toContain("- acme:page-1 (Intro) at 2026-08-01T00:00:00.000Z: boom");
    expect(text).toContain("- and 11 more");
  });

  it("says the document list was not loaded when it is null (member or load failure)", () => {
    expect(buildDiagnosticsReport(row, null, "t")).toContain("Failing documents: not loaded");
  });
});
