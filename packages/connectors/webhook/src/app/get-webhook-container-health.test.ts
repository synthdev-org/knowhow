import { describe, expect, it, vi } from "vitest";

import { GetWebhookContainerHealth } from "./get-webhook-container-health.js";

const HEALTH_FIELDS = {
  lastReceivedAt: "2026-08-05T00:00:00.000Z",
  lastDeliveredAt: "2026-08-05T00:00:05.000Z",
  lastError: null,
  lastErrorAt: null,
};

describe("GetWebhookContainerHealth", () => {
  it("composes the container's stored health fields with a live parked count and a live reconciliation-quarantined count", async () => {
    const webhookContainerStore = { getHealthFields: vi.fn(async () => HEALTH_FIELDS) };
    const pushInboxStore = { countParked: vi.fn(async () => 3) };
    const manifestReconciliationStore = { countQuarantined: vi.fn(async () => 1) };
    const useCase = new GetWebhookContainerHealth({ webhookContainerStore, pushInboxStore, manifestReconciliationStore });

    const result = await useCase.execute({ tenantId: "tenant-1", containerId: "container-1" });

    expect(webhookContainerStore.getHealthFields).toHaveBeenCalledWith("tenant-1", "container-1");
    expect(pushInboxStore.countParked).toHaveBeenCalledWith("tenant-1", "container-1");
    expect(manifestReconciliationStore.countQuarantined).toHaveBeenCalledWith("tenant-1", "container-1");
    expect(result).toEqual({ ...HEALTH_FIELDS, parkedCount: 3, reconciliationQuarantinedCount: 1 });
  });

  it("returns null on a miss without ever calling countParked or countQuarantined", async () => {
    const webhookContainerStore = { getHealthFields: vi.fn(async () => null) };
    const pushInboxStore = { countParked: vi.fn(async () => 0) };
    const manifestReconciliationStore = { countQuarantined: vi.fn(async () => 0) };
    const useCase = new GetWebhookContainerHealth({ webhookContainerStore, pushInboxStore, manifestReconciliationStore });

    const result = await useCase.execute({ tenantId: "tenant-1", containerId: "unknown" });

    expect(result).toBeNull();
    expect(pushInboxStore.countParked).not.toHaveBeenCalled();
    expect(manifestReconciliationStore.countQuarantined).not.toHaveBeenCalled();
  });

  // Regression coverage for the fix (code review finding — connectors/health
  // WP7): this single-container read used to return the raw last_error
  // column while ListWebhookContainerHealth already sanitized it — the same
  // text was redacted on the list screen but leaked in full here.
  it("sanitizes lastError through sanitizeLastError before returning it — same read-boundary redaction as ListWebhookContainerHealth", async () => {
    const webhookContainerStore = {
      getHealthFields: vi.fn(async () => ({
        ...HEALTH_FIELDS,
        lastError: "delivery failed: Authorization: Bearer abc123.def456",
      })),
    };
    const pushInboxStore = { countParked: vi.fn(async () => 0) };
    const manifestReconciliationStore = { countQuarantined: vi.fn(async () => 0) };
    const useCase = new GetWebhookContainerHealth({ webhookContainerStore, pushInboxStore, manifestReconciliationStore });

    const result = await useCase.execute({ tenantId: "tenant-1", containerId: "container-1" });

    expect(result?.lastError).not.toContain("abc123.def456");
    expect(result?.lastError).toContain("Authorization: [REDACTED]");
  });
});
