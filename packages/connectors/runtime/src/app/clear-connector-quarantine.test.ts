// Unit tests for ClearConnectorQuarantine (docs/specs/spec-connector-
// health.md Decision 3; plan-deliver-connector-health.md WP5/Assumption A2).

import { describe, expect, it } from "vitest";

import { ClearConnectorQuarantine } from "./clear-connector-quarantine.js";
import { fakeSyncStateStore, makeSyncState } from "./test-support.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONNECTOR_INSTANCE = "acme-confluence";
const CONTAINER_KEY = "ARCH";

describe("ClearConnectorQuarantine.execute", () => {
  it("resets exactly quarantined/consecutiveFailures/consecutiveErrorRuns, leaving cursor and consecutiveReschedules untouched", async () => {
    const quarantinedRow = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "cursor-should-survive",
      lastIncrementalAt: "2026-07-01T00:00:00.000Z",
      lastError: "boom",
      consecutiveFailures: 10,
      consecutiveReschedules: 4,
      consecutiveErrorRuns: 12,
      quarantined: true,
      nextAttemptAt: null,
    });
    const { store, rows } = fakeSyncStateStore([quarantinedRow]);
    const useCase = new ClearConnectorQuarantine({ syncStateStore: store });

    const result = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);

    expect(result).toEqual({ cleared: true });
    const written = rows.get(`${TENANT_ID}|${CONNECTOR_INSTANCE}|${CONTAINER_KEY}`);
    expect(written).toMatchObject({
      quarantined: false,
      consecutiveFailures: 0,
      consecutiveErrorRuns: 0,
      // Untouched — carried forward verbatim.
      cursor: "cursor-should-survive",
      consecutiveReschedules: 4,
      lastIncrementalAt: "2026-07-01T00:00:00.000Z",
      lastError: "boom",
    });
  });

  it("leaves nextAttemptAt null after the reset — the invariant Assumption A2 leans on to justify bypassing nextSyncState", async () => {
    const quarantinedRow = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      quarantined: true,
      nextAttemptAt: null,
    });
    const { store, rows } = fakeSyncStateStore([quarantinedRow]);
    const useCase = new ClearConnectorQuarantine({ syncStateStore: store });

    await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);

    const written = rows.get(`${TENANT_ID}|${CONNECTOR_INSTANCE}|${CONTAINER_KEY}`);
    expect(written?.nextAttemptAt).toBeNull();
  });

  it("is a safe no-op when the container is not currently quarantined — fields unchanged, no error, no write", async () => {
    const healthyRow = makeSyncState({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      quarantined: false,
      consecutiveFailures: 0,
      consecutiveErrorRuns: 0,
    });
    const { store, rows, upsertCalls } = fakeSyncStateStore([healthyRow]);
    const useCase = new ClearConnectorQuarantine({ syncStateStore: store });

    const result = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);

    expect(result).toEqual({ cleared: false });
    expect(upsertCalls).toEqual([]);
    expect(rows.get(`${TENANT_ID}|${CONNECTOR_INSTANCE}|${CONTAINER_KEY}`)).toEqual(healthyRow);
  });

  it("is a safe no-op when no row exists at all for the container (never synced, or a cross-tenant guess)", async () => {
    const { store, upsertCalls } = fakeSyncStateStore([]);
    const useCase = new ClearConnectorQuarantine({ syncStateStore: store });

    const result = await useCase.execute(TENANT_ID, CONNECTOR_INSTANCE, CONTAINER_KEY);

    expect(result).toEqual({ cleared: false });
    expect(upsertCalls).toEqual([]);
  });
});
