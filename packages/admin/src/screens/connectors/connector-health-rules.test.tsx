// Unit coverage for connector-health-rules.ts's own shared predicates —
// the single source of truth now imported by ConnectorsPanel, ConnectorsScreen,
// and DashboardScreen (see that file's own header comment for the dedup
// this replaced).
import { describe, expect, it } from "vitest";

import type { ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

import {
  connectorAttentionKind,
  connectorNextStep,
  connectorNeedsAttention,
  isSyncStalled,
  secondsSinceProgress,
  STALLED_AFTER_MS,
  webhookNeedsAttention,
} from "./connector-health-rules";

function connector(overrides: Partial<ConnectorHealthSummaryDto> = {}): ConnectorHealthSummaryDto {
  return {
    connectorInstance: "acme-confluence",
    containerKey: "ARCH",
    status: "healthy",
    cursor: "cursor-1",
    lastIncrementalAt: "2026-08-01T00:00:00.000Z",
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastRunOutcome: null,
    errorClass: null,
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

function webhookContainer(overrides: Partial<WebhookContainerHealthSummaryDto> = {}): WebhookContainerHealthSummaryDto {
  return {
    containerId: "container-1",
    name: "Zapier feed",
    lastReceivedAt: "2026-08-01T00:00:00.000Z",
    lastDeliveredAt: null,
    lastError: null,
    lastErrorAt: null,
    parkedCount: 0,
    ...overrides,
  };
}

describe("connectorNeedsAttention", () => {
  it("is true for a quarantined connector", () => {
    expect(connectorNeedsAttention(connector({ status: "quarantined" }))).toBe(true);
  });

  it("is true for a connector with a recent error", () => {
    expect(connectorNeedsAttention(connector({ status: "recent_error" }))).toBe(true);
  });

  it("is false for a healthy connector", () => {
    expect(connectorNeedsAttention(connector({ status: "healthy" }))).toBe(false);
  });

  it("is false for a never-synced connector — never-synced is deliberately not needs-attention", () => {
    expect(connectorNeedsAttention(connector({ status: "never_synced" }))).toBe(false);
  });
});

describe("webhookNeedsAttention", () => {
  it("is true when there are parked events", () => {
    expect(webhookNeedsAttention(webhookContainer({ parkedCount: 1 }))).toBe(true);
  });

  it("is true when lastError is non-null, even with zero parked events", () => {
    expect(webhookNeedsAttention(webhookContainer({ parkedCount: 0, lastError: "delivery failed" }))).toBe(true);
  });

  it("is false when there are no parked events and no lastError", () => {
    expect(webhookNeedsAttention(webhookContainer({ parkedCount: 0, lastError: null }))).toBe(false);
  });
});

describe("connectorAttentionKind", () => {
  it("is null when the row does not need attention", () => {
    expect(connectorAttentionKind(connector({ status: "healthy" }))).toBeNull();
    expect(connectorAttentionKind(connector({ status: "never_synced" }))).toBeNull();
  });

  it("tells a failed run from a run that completed with document errors, without changing the predicate", () => {
    const failed = connector({ status: "recent_error", lastRunOutcome: "failed" });
    const partial = connector({ status: "recent_error", lastRunOutcome: "completed_with_errors" });
    expect(connectorAttentionKind(failed)).toBe("failed_run");
    expect(connectorAttentionKind(partial)).toBe("completed_with_errors");
    expect(connectorNeedsAttention(partial)).toBe(true);
  });

  it("reads a legacy error row with no outcome as a failed run, and quarantine wins over the outcome", () => {
    expect(connectorAttentionKind(connector({ status: "recent_error", lastRunOutcome: null }))).toBe("failed_run");
    expect(connectorAttentionKind(connector({ status: "quarantined", lastRunOutcome: "completed_with_errors" }))).toBe("quarantined");
  });
});

describe("connectorNextStep", () => {
  it("says a quarantined row needs a person", () => {
    const step = connectorNextStep(connector({ status: "quarantined", consecutiveFailures: 10 }));
    expect(step.needsPerson).toBe(true);
    expect(step.sentence).toContain("10 failed attempts");
    expect(step.sentence).toContain("admin clears the quarantine");
  });

  it("says a failed run retries automatically, with the time when known", () => {
    const step = connectorNextStep(connector({ status: "recent_error", lastRunOutcome: "failed", nextAttemptAt: "2026-08-01T12:30:00.000Z" }));
    expect(step.needsPerson).toBe(false);
    expect(step.sentence).toBe("Retrying automatically around Aug 1, 2026, 12:30 PM UTC.");
  });

  it("says how many documents failed for a completed-with-errors run", () => {
    const step = connectorNextStep(connector({ status: "recent_error", lastRunOutcome: "completed_with_errors", lastRunDocumentsFailed: 1 }));
    expect(step.sentence).toBe("The run finished, but 1 document failed. Retrying automatically.");
  });

  it("explains never-synced and is empty for a healthy row", () => {
    expect(connectorNextStep(connector({ status: "never_synced" })).sentence).toBe("Waiting for its first sync.");
    expect(connectorNextStep(connector({ status: "healthy" })).sentence).toBe("");
  });

  it("says earlier attempts failed on a never-synced row that has failures", () => {
    expect(connectorNextStep(connector({ status: "never_synced", consecutiveFailures: 3 })).sentence).toBe(
      "First sync has not completed (3 earlier attempts failed).",
    );
    expect(connectorNextStep(connector({ status: "never_synced", consecutiveFailures: 1 })).sentence).toBe(
      "First sync has not completed (1 earlier attempt failed).",
    );
  });
});

describe("sync stall detection (server clock, fake times)", () => {
  const sync = (lastProgressAt: string) =>
    ({ connectorInstance: "a", containerKey: "b", source: "s", mode: "full", cadence: "sweep", startedAt: "2026-12-17T12:00:00.000Z", pagesDeliveredThisRun: 0, documentsDelivered: 0, documentsFailed: 0, lastProgressAt }) as const;

  it("is not stalled at exactly five minutes and is stalled one second later", () => {
    expect(STALLED_AFTER_MS).toBe(300_000);
    expect(isSyncStalled(sync("2026-12-17T12:00:00.000Z"), "2026-12-17T12:05:00.000Z")).toBe(false);
    expect(isSyncStalled(sync("2026-12-17T12:00:00.000Z"), "2026-12-17T12:05:01.000Z")).toBe(true);
  });

  it("never reports negative seconds when the progress time is ahead of the server clock", () => {
    expect(secondsSinceProgress(sync("2026-12-17T12:00:10.000Z"), "2026-12-17T12:00:00.000Z")).toBe(0);
  });
});
