// Unit coverage for withTenantScopedConnection's error path and adapter
// selection (rule-testing rule 1 — this is genuine new logic with real
// invariants: the connection must always be released even when a
// mid-transaction query throws, a failed ROLLBACK must never mask the
// original error, and the right pool must be selected from a resolved
// dbTarget). Same convention/coverage as
// packages/indexing/src/adapters/postgres/tenant-scoped.test.ts and
// packages/llm-usage/src/adapters/postgres/tenant-scoped.test.ts.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("withTenantScopedConnection error handling", () => {
  it("rolls back and releases the connection, then rethrows the original error, when the wrapped fn's query fails mid-transaction", async () => {
    const executedSql: string[] = [];
    let released = false;
    const upsertError = new Error("upsert failed: constraint violation");

    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (/^INSERT/i.test(sql)) {
          throw upsertError;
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
        (c) => c.query("INSERT INTO connector_sync_state VALUES (1)"),
      ),
    ).rejects.toBe(upsertError);

    expect(executedSql).toContain("ROLLBACK");
    expect(executedSql).not.toContain("COMMIT");
    expect(released).toBe(true);
  });

  it("still propagates the original error (not a rollback error) and still releases the connection when ROLLBACK itself also fails", async () => {
    let released = false;
    const upsertError = new Error("upsert failed: constraint violation");
    const rollbackError = new Error("connection terminated");

    const client: PgPoolClient = {
      query: async (sql: string) => {
        if (/^INSERT/i.test(sql)) {
          throw upsertError;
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
        (c) => c.query("INSERT INTO connector_sync_state VALUES (1)"),
      ),
    ).rejects.toBe(upsertError);

    expect(released).toBe(true);
  });
});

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

  it("propagates a tenant-resolution failure instead of connecting to any pool", async () => {
    const defaultPool = fakePool();

    await expect(
      withTenantScopedConnection(
        { default: defaultPool },
        fakeTenantResolver({ ok: false, reason: "suspended" }),
        TENANT_ID,
        async () => "ok",
      ),
    ).rejects.toThrow(/suspended/);

    expect(defaultPool.connectCalls).toBe(0);
  });
});
