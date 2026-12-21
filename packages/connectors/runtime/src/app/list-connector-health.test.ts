// Unit test for ListConnectorHealth (rule-testing rule 4 — faked
// SyncStateStore port). Proves: one entry per (connector_instance,
// container_key) for the calling tenant, correct status/consecutiveFailures/
// lastError mapping, and that the tenant scoping is a straight passthrough
// to the port (the RLS-backed non-leakage proof itself lives in the
// Postgres integration test).

import { describe, expect, it, vi } from "vitest";

import type { SyncState } from "../domain/sync-state.js";
import { ListConnectorHealth } from "./list-connector-health.js";

function fixtureState(overrides: Partial<SyncState> & { containerKey: string }): SyncState {
  return {
    tenantId: "tenant-1",
    connectorInstance: "acme-confluence",
    cursor: "cursor-1",
    lastIncrementalAt: "2026-08-01T00:00:00.000Z",
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    consecutiveReschedules: 0,
    consecutiveErrorRuns: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastErrorOrigin: null,
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("ListConnectorHealth.execute", () => {
  it("returns one entry per (connectorInstance, containerKey) for the calling tenant, with correct status/quarantined/consecutiveFailures/lastError mapping", async () => {
    const rows = [
      fixtureState({ containerKey: "ARCH", quarantined: false, lastError: null }),
      fixtureState({
        containerKey: "ENG",
        connectorInstance: "acme-slack",
        quarantined: true,
        lastError: "auth failed",
        consecutiveFailures: 5,
      }),
    ];
    const syncStateStore = { listByTenant: vi.fn(async (tenantId: string) => (tenantId === "tenant-1" ? rows : [])) };
    const useCase = new ListConnectorHealth({ syncStateStore });

    const result = await useCase.execute("tenant-1");

    expect(syncStateStore.listByTenant).toHaveBeenCalledWith("tenant-1");
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      status: "healthy",
      quarantined: false,
      lastError: null,
    });
    expect(result[1]).toMatchObject({
      connectorInstance: "acme-slack",
      containerKey: "ENG",
      status: "quarantined",
      quarantined: true,
      consecutiveFailures: 5,
      lastError: "auth failed",
    });
  });

  it("returns an empty array for a tenant with no sync-state rows", async () => {
    const syncStateStore = { listByTenant: vi.fn(async () => []) };
    const useCase = new ListConnectorHealth({ syncStateStore });

    await expect(useCase.execute("tenant-empty")).resolves.toEqual([]);
  });

  it("sanitizes lastError before it crosses the port, without mutating the underlying row", async () => {
    const row = fixtureState({ containerKey: "ARCH", lastError: "GET https://x?token=super-secret failed" });
    const syncStateStore = { listByTenant: vi.fn(async () => [row]) };
    const useCase = new ListConnectorHealth({ syncStateStore });

    const [summary] = await useCase.execute("tenant-1");

    expect(summary?.lastError).not.toContain("super-secret");
    // The row object handed back by the fake store is untouched — proves
    // sanitization happens at the mapping boundary, never by mutating the
    // input.
    expect(row.lastError).toBe("GET https://x?token=super-secret failed");
  });

  it("maps a never-synced row (cursor null, no timestamps) to the never_synced status, not needs-attention", async () => {
    const row = fixtureState({ containerKey: "FRESH", cursor: null, lastIncrementalAt: null, lastSweepAt: null });
    const syncStateStore = { listByTenant: vi.fn(async () => [row]) };
    const useCase = new ListConnectorHealth({ syncStateStore });

    const [summary] = await useCase.execute("tenant-1");

    expect(summary?.status).toBe("never_synced");
  });

  it("derives lastRunOutcome and errorClass, keeping status recent_error for a completed-with-errors run", async () => {
    const rows = [
      fixtureState({ containerKey: "A", lastError: "inst:doc-1: Entity failed to be updated: 3", lastErrorOrigin: "documents", lastRunDocumentsDelivered: 99, lastRunDocumentsFailed: 1 }),
      fixtureState({ containerKey: "B", lastError: "401 Unauthorized", lastErrorOrigin: "run", nextAttemptAt: "2026-08-01T01:00:00.000Z" }),
      fixtureState({ containerKey: "C", lastError: "legacy row error", lastErrorOrigin: null }),
      fixtureState({ containerKey: "D" }),
    ];
    const result = await new ListConnectorHealth({ syncStateStore: { listByTenant: async () => rows } }).execute("tenant-1");

    expect(result.map((r) => [r.status, r.lastRunOutcome, r.errorClass])).toEqual([
      ["recent_error", "completed_with_errors", "transient"],
      ["recent_error", "failed", "persistent"],
      ["recent_error", "failed", "persistent"],
      ["healthy", null, null],
    ]);
    expect(result[0]).toMatchObject({ lastRunDocumentsDelivered: 99, lastRunDocumentsFailed: 1 });
    expect(result[1]?.nextAttemptAt).toBe("2026-08-01T01:00:00.000Z");
  });
});
