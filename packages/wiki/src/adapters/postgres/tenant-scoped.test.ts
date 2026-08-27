// Unit coverage for withTenantScopedConnection's branches (rule-testing
// rule 1 — this is genuine new logic with real invariants: the connection
// must always be released even when a mid-transaction query throws, a
// failed ROLLBACK must never mask the original error, tenant-unusable
// resolutions must throw before any pool is touched, an unregistered
// db_target must throw without connecting, and dbTarget-based pool
// selection — including the null -> "default" fallback — must pick the
// right pool). pg-structure-store.integration.test.ts only ever exercises
// the happy path (every call resolves { ok: true, dbTarget: null } against
// queries that never fail), so this file exists specifically to exercise
// the branches that were otherwise dead code as far as the wiki package's
// suite was concerned. Mirrors
// packages/indexing/src/adapters/postgres/tenant-scoped.test.ts (and
// llm-usage's/connectors-runtime's own copies) — each tenant-owning module
// hand-rolls this exact shape itself (architecture rule 5), so each gets its
// own copy of the test rather than importing another module's.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("withTenantScopedConnection tenant resolution", () => {
  it("throws when the tenant resolution is unusable, without connecting to any pool", async () => {
    const pool = fakePool();

    await expect(
      withTenantScopedConnection(
        { default: pool },
        fakeTenantResolver({ ok: false, reason: "suspended" }),
        TENANT_ID,
        async () => "ok",
      ),
    ).rejects.toThrow(`cannot access wiki data: tenant "${TENANT_ID}" is suspended`);

    expect(pool.connectCalls).toBe(0);
  });
});

describe("withTenantScopedConnection error handling", () => {
  it("rolls back and releases the connection, then rethrows the original error, when the wrapped fn's query fails mid-transaction", async () => {
    const executedSql: string[] = [];
    let released = false;
    const insertError = new Error("insert failed: duplicate key");

    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (/^INSERT/i.test(sql)) {
          throw insertError;
        }
        return { rows: [] as never[] };
      },
      release: () => {
        released = true;
      },
    };
    const pool: PgPool = { connect: async () => client };

    await expect(
      withTenantScopedConnection(
        { default: pool },
        fakeTenantResolver({ ok: true, dbTarget: null }),
        TENANT_ID,
        (c) => c.query("INSERT INTO whatever VALUES (1)"),
      ),
    ).rejects.toBe(insertError);

    expect(executedSql).toContain("ROLLBACK");
    expect(executedSql).not.toContain("COMMIT");
    expect(released).toBe(true);
  });

  it("still propagates the original error (not a rollback error) and still releases the connection when ROLLBACK itself also fails", async () => {
    let released = false;
    const insertError = new Error("insert failed: duplicate key");
    const rollbackError = new Error("connection terminated");

    const client: PgPoolClient = {
      query: async (sql: string) => {
        if (/^INSERT/i.test(sql)) {
          throw insertError;
        }
        if (/^ROLLBACK/i.test(sql)) {
          throw rollbackError;
        }
        return { rows: [] as never[] };
      },
      release: () => {
        released = true;
      },
    };
    const pool: PgPool = { connect: async () => client };

    await expect(
      withTenantScopedConnection(
        { default: pool },
        fakeTenantResolver({ ok: true, dbTarget: null }),
        TENANT_ID,
        (c) => c.query("INSERT INTO whatever VALUES (1)"),
      ),
    ).rejects.toBe(insertError);

    expect(released).toBe(true);
  });
});

// Adapter-selection coverage: given a TenantResolution, pick the right pool
// against a faked TenantResolver + fake pool map — no real Postgres. Every
// other test in this file registers exactly one pool under "default", so it
// can never actually prove selection among several — these tests register
// two distinct pools and assert which one's `connect()` fired.
function fakePool(): PgPool & { connectCalls: number } {
  const client: PgPoolClient = {
    query: async () => ({ rows: [] as never[] }),
    release: () => {},
  };
  const pool = {
    connectCalls: 0,
    connect: async () => {
      pool.connectCalls += 1;
      return client;
    },
  };
  return pool;
}

describe("withTenantScopedConnection adapter selection", () => {
  it("selects the pool keyed by the resolved dbTarget, not the default pool", async () => {
    const defaultPool = fakePool();
    const secondaryPool = fakePool();

    await withTenantScopedConnection(
      { default: defaultPool, secondary: secondaryPool },
      fakeTenantResolver({ ok: true, dbTarget: "secondary" }),
      TENANT_ID,
      async () => "ok",
    );

    expect(secondaryPool.connectCalls).toBe(1);
    expect(defaultPool.connectCalls).toBe(0);
  });

  it("falls back to the default pool when dbTarget is null", async () => {
    const defaultPool = fakePool();
    const secondaryPool = fakePool();

    await withTenantScopedConnection(
      { default: defaultPool, secondary: secondaryPool },
      fakeTenantResolver({ ok: true, dbTarget: null }),
      TENANT_ID,
      async () => "ok",
    );

    expect(defaultPool.connectCalls).toBe(1);
    expect(secondaryPool.connectCalls).toBe(0);
  });

  it("throws when the resolved dbTarget names a pool key absent from the pool map, without connecting to any pool", async () => {
    const defaultPool = fakePool();

    await expect(
      withTenantScopedConnection(
        { default: defaultPool },
        fakeTenantResolver({ ok: true, dbTarget: "unregistered" }),
        TENANT_ID,
        async () => "ok",
      ),
    ).rejects.toThrow('no connection pool registered for db_target "unregistered"');

    expect(defaultPool.connectCalls).toBe(0);
  });
});
