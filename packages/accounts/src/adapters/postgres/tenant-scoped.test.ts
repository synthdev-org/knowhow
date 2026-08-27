// Unit coverage for the management-path helper shared by all four of this
// module's repository adapters (rule-testing rule 1 — new logic with
// branches needs a unit test). Fakes a `PgPool`/`PgPoolClient` (a port
// boundary this module itself defines) rather than a real Postgres
// connection — the real-DB proof that `SET LOCAL` actually enforces RLS
// lives in the one integration suite.

import { describe, expect, it } from "vitest";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { isUniqueViolationError, withManagementConnection } from "./tenant-scoped.js";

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

describe("withManagementConnection", () => {
  it("opens a transaction, sets app.tenant_id, runs the callback, then commits and releases", async () => {
    const pool = fakePool();

    const result = await withManagementConnection(
      pool,
      "11111111-1111-1111-1111-111111111111",
      async () => "done",
    );

    expect(result).toBe("done");
    expect(pool.queries.map((q) => q.sql)).toEqual(["BEGIN", expect.any(String), "COMMIT"]);
    expect(pool.queries[1]?.params).toEqual(["11111111-1111-1111-1111-111111111111"]);
    expect(pool.released).toBe(true);
  });

  it("rolls back and releases, then rethrows, when the callback fails", async () => {
    const pool = fakePool();

    await expect(
      withManagementConnection(pool, "22222222-2222-2222-2222-222222222222", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(pool.queries.map((q) => q.sql)).toEqual(["BEGIN", expect.any(String), "ROLLBACK"]);
    expect(pool.released).toBe(true);
  });

  it("still releases the connection even if the rollback itself fails", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    let released = false;
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql === "ROLLBACK") {
          throw new Error("connection already closed");
        }
        return { rows: [] };
      },
      release: () => {
        released = true;
      },
    };
    const pool: PgPool = { connect: async () => client };

    await expect(
      withManagementConnection(pool, "33333333-3333-3333-3333-333333333333", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(released).toBe(true);
  });
});

describe("isUniqueViolationError", () => {
  it("is true for an error object carrying Postgres's unique-violation code", () => {
    expect(isUniqueViolationError({ code: "23505" })).toBe(true);
  });

  it("is false for a different error code", () => {
    expect(isUniqueViolationError({ code: "23503" })).toBe(false);
  });

  it("is false for a plain Error with no code property", () => {
    expect(isUniqueViolationError(new Error("boom"))).toBe(false);
  });

  it("is false for non-object values", () => {
    expect(isUniqueViolationError("boom")).toBe(false);
    expect(isUniqueViolationError(null)).toBe(false);
    expect(isUniqueViolationError(undefined)).toBe(false);
  });
});
