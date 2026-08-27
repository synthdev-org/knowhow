// Unit test for ListWebhookContainerHealth (rule-testing rule 4 — faked
// WebhookContainerStore/PushInboxStore ports). Proves: one entry per webhook
// container for the calling tenant, correct field mapping (including
// sanitized lastError), and that the batched listHealthByTenant/
// countParkedByTenant calls are used (not a per-container N+1 pattern) — the
// RLS-backed non-leakage proof itself lives in the Postgres integration
// tests (already covering both store methods).

import { describe, expect, it, vi } from "vitest";

import type { WebhookContainerHealthListRow } from "../domain/webhook-container-store.js";
import { ListWebhookContainerHealth } from "./list-webhook-container-health.js";

function fixtureRow(overrides: Partial<WebhookContainerHealthListRow> & { id: string }): WebhookContainerHealthListRow {
  return {
    name: "Zapier feed",
    lastReceivedAt: null,
    lastDeliveredAt: null,
    lastError: null,
    lastErrorAt: null,
    ...overrides,
  };
}

describe("ListWebhookContainerHealth.execute", () => {
  it("returns one entry per webhook container for the calling tenant, composing ONE listHealthByTenant call + ONE countParkedByTenant call", async () => {
    const rows = [
      fixtureRow({ id: "container-a", name: "Zapier feed" }),
      fixtureRow({
        id: "container-b",
        name: "Make feed",
        lastReceivedAt: "2026-08-05T00:00:00.000Z",
        lastError: "delivery failed",
        lastErrorAt: "2026-08-05T00:00:01.000Z",
      }),
    ];
    const webhookContainerStore = {
      listHealthByTenant: vi.fn(async (tenantId: string) => (tenantId === "tenant-1" ? rows : [])),
    };
    const pushInboxStore = {
      countParkedByTenant: vi.fn(async (tenantId: string) => (tenantId === "tenant-1" ? new Map([["container-b", 4]]) : new Map())),
    };
    const useCase = new ListWebhookContainerHealth({ webhookContainerStore, pushInboxStore });

    const result = await useCase.execute("tenant-1");

    // Exactly one call each — the N+1 fix's own regression proof.
    expect(webhookContainerStore.listHealthByTenant).toHaveBeenCalledTimes(1);
    expect(webhookContainerStore.listHealthByTenant).toHaveBeenCalledWith("tenant-1");
    expect(pushInboxStore.countParkedByTenant).toHaveBeenCalledTimes(1);
    expect(pushInboxStore.countParkedByTenant).toHaveBeenCalledWith("tenant-1");

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ containerId: "container-a", name: "Zapier feed", parkedCount: 0, lastError: null });
    expect(result[1]).toMatchObject({
      containerId: "container-b",
      name: "Make feed",
      parkedCount: 4,
      lastReceivedAt: "2026-08-05T00:00:00.000Z",
      lastError: "delivery failed",
    });
  });

  it("returns an empty array for a tenant with no webhook containers", async () => {
    const webhookContainerStore = { listHealthByTenant: vi.fn(async () => []) };
    const pushInboxStore = { countParkedByTenant: vi.fn(async () => new Map()) };
    const useCase = new ListWebhookContainerHealth({ webhookContainerStore, pushInboxStore });

    await expect(useCase.execute("tenant-empty")).resolves.toEqual([]);
  });

  it("sanitizes lastError before it crosses the port, without mutating the underlying row", async () => {
    const row = fixtureRow({ id: "container-a", lastError: "GET https://x?token=super-secret failed" });
    const webhookContainerStore = { listHealthByTenant: vi.fn(async () => [row]) };
    const pushInboxStore = { countParkedByTenant: vi.fn(async () => new Map()) };
    const useCase = new ListWebhookContainerHealth({ webhookContainerStore, pushInboxStore });

    const [summary] = await useCase.execute("tenant-1");

    expect(summary?.lastError).not.toContain("super-secret");
    // The row handed back by the fake store is untouched — proves
    // sanitization happens at the mapping boundary, never by mutating the
    // input.
    expect(row.lastError).toBe("GET https://x?token=super-secret failed");
  });

  it("defaults parkedCount to 0 for a container absent from the parked-counts map", async () => {
    const row = fixtureRow({ id: "container-a" });
    const webhookContainerStore = { listHealthByTenant: vi.fn(async () => [row]) };
    const pushInboxStore = { countParkedByTenant: vi.fn(async () => new Map()) };
    const useCase = new ListWebhookContainerHealth({ webhookContainerStore, pushInboxStore });

    const result = await useCase.execute("tenant-1");

    expect(result).toEqual([
      { containerId: "container-a", name: "Zapier feed", lastReceivedAt: null, lastDeliveredAt: null, lastError: null, lastErrorAt: null, parkedCount: 0 },
    ]);
  });
});
