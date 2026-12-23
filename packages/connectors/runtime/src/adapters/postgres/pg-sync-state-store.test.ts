// Unit coverage for PgSyncStateStore's row-mapping wiring (rule-testing rule
// 1) — a fake PgPool/PgPoolClient stands in for Postgres, so the
// select-row -> SyncState mapping (including the "no row = null" first-sync
// case) and the upsert parameter order are exercised without a real DB. The
// real-DB proof (real inserted rows, real ON CONFLICT behavior, real RLS
// enforcement) lives in the one integration suite
// (sync-state.integration.test.ts).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { SyncStateWrite } from "../../domain/sync-state.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgSyncStateStore } from "./pg-sync-state-store.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

interface FakeSyncStateRow {
  tenant_id: string;
  connector_instance: string;
  container_key: string;
  cursor: string | null;
  last_incremental_at: string | Date | null;
  last_sweep_at: string | Date | null;
  last_error: string | null;
  consecutive_failures: number;
  consecutive_reschedules: number;
  consecutive_error_runs: number;
  quarantined: boolean;
  next_attempt_at: string | Date | null;
  updated_at: string | Date;
}

function fakePoolReturning(selectRows: FakeSyncStateRow[]) {
  const upserted: unknown[][] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("SELECT") && sql.includes("connector_sync_state")) {
        return { rows: selectRows as never[] };
      }
      if (sql.includes("INSERT INTO connector_sync_state")) {
        upserted.push(params ?? []);
        return { rows: [] };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return { pool, upserted };
}

const FULL_ROW: FakeSyncStateRow = {
  tenant_id: TENANT_ID,
  connector_instance: "acme-confluence",
  container_key: "ARCH",
  cursor: "2026-07-01T00:00:00Z",
  last_incremental_at: "2026-07-01T00:05:00Z",
  last_sweep_at: null,
  last_error: null,
  consecutive_failures: 0,
  consecutive_reschedules: 0,
  consecutive_error_runs: 0,
  quarantined: false,
  next_attempt_at: null,
  updated_at: "2026-07-01T00:05:00Z",
};

// Upsert parameter order ($1..$15), named so tests assert by column, not magic index.
const UPSERT_PARAM_NAMES = [
  "tenantId", "connectorInstance", "containerKey", "cursor", "lastIncrementalAt", "lastSweepAt", "lastError",
  "consecutiveFailures", "consecutiveReschedules", "consecutiveErrorRuns", "quarantined", "nextAttemptAt",
  "lastRunDocumentsDelivered", "lastRunDocumentsFailed", "lastErrorOrigin",
] as const;
function upsertParams(params: readonly unknown[] | undefined): Record<(typeof UPSERT_PARAM_NAMES)[number], unknown> {
  return Object.fromEntries(UPSERT_PARAM_NAMES.map((name, i) => [name, params?.[i]])) as Record<(typeof UPSERT_PARAM_NAMES)[number], unknown>;
}

describe("PgSyncStateStore.get", () => {
  it("maps a found row to a SyncState with camelCase fields", async () => {
    const { pool } = fakePoolReturning([FULL_ROW]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const state = await store.get(TENANT_ID, "acme-confluence", "ARCH");

    expect(state).toEqual({
      tenantId: TENANT_ID,
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      cursor: "2026-07-01T00:00:00Z",
      lastIncrementalAt: "2026-07-01T00:05:00Z",
      lastSweepAt: null,
      lastError: null,
      consecutiveFailures: 0,
      consecutiveReschedules: 0,
      consecutiveErrorRuns: 0,
      quarantined: false,
      nextAttemptAt: null,
      updatedAt: "2026-07-01T00:05:00Z",
    });
  });

  it("returns null (not an error) when the container has never synced", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const state = await store.get(TENANT_ID, "acme-confluence", "NEVER_SYNCED");

    expect(state).toBeNull();
  });

  it("maps a non-null next_attempt_at through to nextAttemptAt", async () => {
    const row: FakeSyncStateRow = { ...FULL_ROW, next_attempt_at: "2026-07-01T00:10:00Z" };
    const { pool } = fakePoolReturning([row]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const state = await store.get(TENANT_ID, "acme-confluence", "ARCH");

    expect(state?.nextAttemptAt).toBe("2026-07-01T00:10:00Z");
  });

  it("converts Date-typed timestamp columns to ISO strings (node-pg's default timestamptz shape)", async () => {
    const row: FakeSyncStateRow = {
      ...FULL_ROW,
      last_incremental_at: new Date("2026-07-01T00:05:00Z"),
      last_sweep_at: new Date("2026-07-01T00:06:00Z"),
      next_attempt_at: new Date("2026-07-01T00:10:00Z"),
      updated_at: new Date("2026-07-01T00:07:00Z"),
    };
    const { pool } = fakePoolReturning([row]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const state = await store.get(TENANT_ID, "acme-confluence", "ARCH");

    expect(state?.lastIncrementalAt).toBe("2026-07-01T00:05:00.000Z");
    expect(state?.lastSweepAt).toBe("2026-07-01T00:06:00.000Z");
    expect(state?.nextAttemptAt).toBe("2026-07-01T00:10:00.000Z");
    expect(state?.updatedAt).toBe("2026-07-01T00:07:00.000Z");
  });

  it("maps a non-zero consecutive_reschedules through to consecutiveReschedules, independently of consecutive_failures", async () => {
    const row: FakeSyncStateRow = { ...FULL_ROW, consecutive_failures: 0, consecutive_reschedules: 3 };
    const { pool } = fakePoolReturning([row]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const state = await store.get(TENANT_ID, "acme-confluence", "ARCH");

    expect(state?.consecutiveFailures).toBe(0);
    expect(state?.consecutiveReschedules).toBe(3);
  });
});

describe("PgSyncStateStore.upsert", () => {
  it("passes the full write shape as positional params in the fixed column order", async () => {
    const { pool, upserted } = fakePoolReturning([]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const write: SyncStateWrite = {
      tenantId: TENANT_ID,
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      cursor: "cursor-1",
      lastIncrementalAt: "2026-07-01T00:00:00Z",
      lastSweepAt: null,
      lastError: null,
      consecutiveFailures: 2,
      consecutiveReschedules: 5,
      consecutiveErrorRuns: 1,
      quarantined: false,
      nextAttemptAt: "2026-07-01T00:05:00Z",
      lastRunDocumentsDelivered: 7,
      lastRunDocumentsFailed: 2,
      lastErrorOrigin: "documents",
    };

    await store.upsert(write);

    expect(upserted).toEqual([
      [
        TENANT_ID,
        "acme-confluence",
        "ARCH",
        "cursor-1",
        "2026-07-01T00:00:00Z",
        null,
        null,
        2,
        5,
        1,
        false,
        "2026-07-01T00:05:00Z",
        7,
        2,
        "documents",
      ],
    ]);
  });

  it("passes a null nextAttemptAt through as null, not omitted or coerced", async () => {
    const { pool, upserted } = fakePoolReturning([]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const write: SyncStateWrite = {
      tenantId: TENANT_ID,
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      cursor: "cursor-1",
      lastIncrementalAt: null,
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
    };

    await store.upsert(write);

    expect(upsertParams(upserted[0]).nextAttemptAt).toBeNull();
  });

  it("passes consecutiveReschedules as its own positional param, distinct from consecutiveFailures", async () => {
    const { pool, upserted } = fakePoolReturning([]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const write: SyncStateWrite = {
      tenantId: TENANT_ID,
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      cursor: "cursor-1",
      lastIncrementalAt: null,
      lastSweepAt: null,
      lastError: null,
      consecutiveFailures: 0,
      consecutiveReschedules: 4,
      consecutiveErrorRuns: 0,
      quarantined: false,
      nextAttemptAt: null,
      lastRunDocumentsDelivered: 0,
      lastRunDocumentsFailed: 0,
      lastErrorOrigin: null,
    };

    await store.upsert(write);

    // consecutive_failures ($8) stays 0 while consecutive_reschedules ($9) is 4.
    expect(upsertParams(upserted[0]).consecutiveFailures).toBe(0);
    expect(upsertParams(upserted[0]).consecutiveReschedules).toBe(4);
  });
});

describe("PgSyncStateStore.listByInstance", () => {
  it("maps every returned row for the instance", async () => {
    const secondRow: FakeSyncStateRow = { ...FULL_ROW, container_key: "PRICING", cursor: null };
    const { pool } = fakePoolReturning([FULL_ROW, secondRow]);
    const store = new PgSyncStateStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const states = await store.listByInstance(TENANT_ID, "acme-confluence");

    expect(states.map((s) => s.containerKey)).toEqual(["ARCH", "PRICING"]);
    expect(states[1]?.cursor).toBeNull();
  });

  it("propagates a tenant-resolution failure instead of querying", async () => {
    const { pool } = fakePoolReturning([]);
    const store = new PgSyncStateStore(
      { default: pool },
      fakeTenantResolver({ ok: false, reason: "not_found" }),
    );

    await expect(store.listByInstance(TENANT_ID, "acme-confluence")).rejects.toThrow(/not_found/);
  });
});
