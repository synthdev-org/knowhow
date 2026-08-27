// Unit coverage for connector-health-rules.ts's own shared predicates —
// the single source of truth now imported by ConnectorsPanel, ConnectorsScreen,
// and DashboardScreen (see that file's own header comment for the dedup
// this replaced).
import { describe, expect, it } from "vitest";

import type { ConnectorHealthSummaryDto, WebhookContainerHealthSummaryDto } from "@knowhow/accounts/http-contract";

import { connectorNeedsAttention, webhookNeedsAttention } from "./connector-health-rules";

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
