import { describe, expect, it } from "vitest";

import type { PersistedTenantState } from "../domain/tenant-license-store.js";
import type { PgPool, PgPoolClient } from "../adapters/postgres/postgres-tenant-license-store.js";
import type { TenantEntitlementWriteAction } from "./tenant-entitlement-writer-impl.js";
import { TenantEntitlementWriterImpl } from "./tenant-entitlement-writer-impl.js";

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

function fakePool(currentSetting: string | null): { pool: PgPool; queries: RecordedQuery[]; released: boolean } {
  const queries: RecordedQuery[] = [];
  const state = { released: false };
  const client: PgPoolClient = {
    query: async <T = unknown>(sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("current_setting")) {
        return { rows: [{ t: currentSetting }] as T[] };
      }
      return { rows: [] as T[] };
    },
    release: () => {
      state.released = true;
    },
  };
  const pool: PgPool = { connect: async () => client };
  return { pool, queries, get released() { return state.released; } } as { pool: PgPool; queries: RecordedQuery[]; released: boolean };
}

function fakeStore(): { write: (tenantId: string, state: PersistedTenantState) => Promise<void>; calls: Array<{ tenantId: string; state: PersistedTenantState }> } {
  const calls: Array<{ tenantId: string; state: PersistedTenantState }> = [];
  return {
    calls,
    write: async (tenantId, state) => {
      calls.push({ tenantId, state });
    },
  };
}

/** Capturing fake for the optional `onWrite` observability callback — plain
 * recorded calls, no mocking library (rule-testing rule 4). */
function fakeOnWrite(): {
  calls: Array<{ tenantId: string; action: TenantEntitlementWriteAction }>;
  record: (tenantId: string, action: TenantEntitlementWriteAction) => void;
} {
  const calls: Array<{ tenantId: string; action: TenantEntitlementWriteAction }> = [];
  return { calls, record: (tenantId, action) => void calls.push({ tenantId, action }) };
}

describe("TenantEntitlementWriterImpl", () => {
  it("grantTrial inserts with ON CONFLICT DO NOTHING and the tenant-scoped SET LOCAL sequence", async () => {
    const { pool, queries } = fakePool("tenant-1");
    const store = fakeStore();
    const writer = new TenantEntitlementWriterImpl(pool, store);
    const expiresAt = new Date("2026-08-18T00:00:00.000Z");

    await writer.grantTrial("tenant-1", expiresAt);

    expect(queries.some((q) => q.sql.includes("set_config"))).toBe(true);
    const insert = queries.find((q) => q.sql.includes("ON CONFLICT (tenant_id) DO NOTHING"));
    expect(insert).toBeDefined();
    expect(insert?.params).toEqual(["tenant-1", expiresAt]);
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(true);
  });

  it("grantTrial throws RlsTenantMismatchError and rolls back when the session tenant context is wrong", async () => {
    const { pool, queries } = fakePool("some-other-tenant");
    const store = fakeStore();
    const writer = new TenantEntitlementWriterImpl(pool, store);

    await expect(writer.grantTrial("tenant-1", new Date())).rejects.toThrow(/RlsTenantMismatchError|licensing.tenant_state/);
    expect(queries.some((q) => q.sql === "ROLLBACK")).toBe(true);
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(false);
  });

  it("setLapsed delegates to the store's write with the given reason/asOf", async () => {
    const { pool } = fakePool("tenant-1");
    const store = fakeStore();
    const writer = new TenantEntitlementWriterImpl(pool, store);
    const asOf = new Date("2026-08-04T00:00:00.000Z");

    await writer.setLapsed("tenant-1", "subscription_lapsed", asOf);

    expect(store.calls).toEqual([{ tenantId: "tenant-1", state: { notValidSince: asOf, notValidReason: "subscription_lapsed" } }]);
  });

  it("clear delegates to the store's write with null/null (valid again)", async () => {
    const { pool } = fakePool("tenant-1");
    const store = fakeStore();
    const writer = new TenantEntitlementWriterImpl(pool, store);

    await writer.clear("tenant-1");

    expect(store.calls).toEqual([{ tenantId: "tenant-1", state: { notValidSince: null, notValidReason: null } }]);
  });

  // --- onWrite observability callback (docs/plans/plan-deliver-licensing.md
  // task #8). licensing/ is a true leaf with zero npm dependencies and no
  // @opentelemetry/api import (spec-licensing.md Decision 4), so the only
  // signal it can expose is a plain callback the composition root turns into
  // a real Counter (`licensing_tenant_entitlement_write_total`).
  it("calls onWrite with (tenantId, 'grantTrial') after the transaction commits", async () => {
    const { pool, queries } = fakePool("tenant-1");
    const onWrite = fakeOnWrite();
    const writer = new TenantEntitlementWriterImpl(pool, fakeStore(), onWrite.record);

    await writer.grantTrial("tenant-1", new Date("2026-08-18T00:00:00.000Z"));

    expect(onWrite.calls).toEqual([{ tenantId: "tenant-1", action: "grantTrial" }]);
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(true);
  });

  it("calls onWrite for a grantTrial whose ON CONFLICT DO NOTHING inserted no row (every non-throwing write attempt counts)", async () => {
    // The faked pool returns zero rows for the INSERT either way — which is
    // exactly the point: a true no-op retry is indistinguishable from a real
    // insert to this class, so the metric deliberately reports both, matching
    // RefreshLicenseState's own "log every persist() call" semantics.
    const { pool } = fakePool("tenant-1");
    const onWrite = fakeOnWrite();
    const writer = new TenantEntitlementWriterImpl(pool, fakeStore(), onWrite.record);

    await writer.grantTrial("tenant-1", new Date("2026-08-18T00:00:00.000Z"));
    await writer.grantTrial("tenant-1", new Date("2026-09-30T00:00:00.000Z"));

    expect(onWrite.calls).toEqual([
      { tenantId: "tenant-1", action: "grantTrial" },
      { tenantId: "tenant-1", action: "grantTrial" },
    ]);
  });

  it("does not call onWrite when grantTrial throws (a rolled-back attempt is not a write)", async () => {
    const { pool } = fakePool("some-other-tenant");
    const onWrite = fakeOnWrite();
    const writer = new TenantEntitlementWriterImpl(pool, fakeStore(), onWrite.record);

    await expect(writer.grantTrial("tenant-1", new Date())).rejects.toThrow();

    expect(onWrite.calls).toEqual([]);
  });

  it("calls onWrite with (tenantId, 'setLapsed') after the store write succeeds", async () => {
    const { pool } = fakePool("tenant-1");
    const onWrite = fakeOnWrite();
    const writer = new TenantEntitlementWriterImpl(pool, fakeStore(), onWrite.record);

    await writer.setLapsed("tenant-7", "suspended", new Date("2026-08-04T00:00:00.000Z"));

    expect(onWrite.calls).toEqual([{ tenantId: "tenant-7", action: "setLapsed" }]);
  });

  it("calls onWrite with (tenantId, 'clear') after the store write succeeds", async () => {
    const { pool } = fakePool("tenant-1");
    const onWrite = fakeOnWrite();
    const writer = new TenantEntitlementWriterImpl(pool, fakeStore(), onWrite.record);

    await writer.clear("tenant-9");

    expect(onWrite.calls).toEqual([{ tenantId: "tenant-9", action: "clear" }]);
  });

  it("does not call onWrite when the underlying store write throws", async () => {
    const { pool } = fakePool("tenant-1");
    const onWrite = fakeOnWrite();
    const throwingStore = {
      write: async () => {
        throw new Error("store unavailable");
      },
    };
    const writer = new TenantEntitlementWriterImpl(pool, throwingStore, onWrite.record);

    await expect(writer.clear("tenant-9")).rejects.toThrow("store unavailable");
    await expect(writer.setLapsed("tenant-9", "subscription_lapsed", new Date())).rejects.toThrow("store unavailable");

    expect(onWrite.calls).toEqual([]);
  });

  it("works unchanged when no onWrite callback is supplied (it stays optional)", async () => {
    const { pool } = fakePool("tenant-1");
    const writer = new TenantEntitlementWriterImpl(pool, fakeStore());

    await expect(writer.grantTrial("tenant-1", new Date())).resolves.toBeUndefined();
    await expect(writer.clear("tenant-1")).resolves.toBeUndefined();
  });
});
