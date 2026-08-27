// Unit coverage for the resolve-then-acquire helper shared by this module's
// two Postgres adapters (rule-testing rule 1 — new logic with branches needs
// a unit test). Fakes a `PgPool`/`PgPoolClient` (a port boundary this module
// itself defines) rather than a real Postgres connection — the real-DB proof
// that `SET LOCAL` actually enforces RLS lives in the one integration suite.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

function fakePool(): PgPool & { queries: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  let released = false;
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
    release: () => {
      released = true;
    },
  };
  return {
    queries,
    get released() {
      return released;
    },
    connect: async () => client,
  };
}

describe("withTenantScopedConnection", () => {
  it("resolves the tenant, opens a transaction, sets app.tenant_id, then commits and releases", async () => {
    const pool = fakePool();
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });

    const result = await withTenantScopedConnection(
      { default: pool },
      tenantResolver,
      "11111111-1111-1111-1111-111111111111",
      async () => "done",
    );

    expect(result).toBe("done");
    expect(pool.queries.map((q) => q.sql)).toEqual(["BEGIN", expect.any(String), "COMMIT"]);
    expect(pool.queries[1]?.params).toEqual(["11111111-1111-1111-1111-111111111111"]);
    expect(pool.released).toBe(true);
  });

  it("routes to the pool keyed by the resolved db_target, defaulting to 'default' when null", async () => {
    const defaultPool = fakePool();
    const dedicatedPool = fakePool();
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: "acme-dedicated" });

    await withTenantScopedConnection(
      { default: defaultPool, "acme-dedicated": dedicatedPool },
      tenantResolver,
      "22222222-2222-2222-2222-222222222222",
      async () => undefined,
    );

    expect(dedicatedPool.queries.length).toBeGreaterThan(0);
    expect(defaultPool.queries.length).toBe(0);
  });

  it("throws without acquiring a connection when the tenant is unusable", async () => {
    const pool = fakePool();
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "suspended" });

    await expect(
      withTenantScopedConnection({ default: pool }, tenantResolver, "33333333-3333-3333-3333-333333333333", async () => "x"),
    ).rejects.toThrow(/suspended/);
    expect(pool.queries).toEqual([]);
  });

  it("throws when no pool is registered for the resolved db_target", async () => {
    const pool = fakePool();
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: "unregistered-target" });

    await expect(
      withTenantScopedConnection({ default: pool }, tenantResolver, "44444444-4444-4444-4444-444444444444", async () => "x"),
    ).rejects.toThrow(/unregistered-target/);
  });

  it("rolls back and releases, then rethrows, when the callback fails", async () => {
    const pool = fakePool();
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });

    await expect(
      withTenantScopedConnection({ default: pool }, tenantResolver, "55555555-5555-5555-5555-555555555555", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(pool.queries.map((q) => q.sql)).toEqual(["BEGIN", expect.any(String), "ROLLBACK"]);
    expect(pool.released).toBe(true);
  });
});
