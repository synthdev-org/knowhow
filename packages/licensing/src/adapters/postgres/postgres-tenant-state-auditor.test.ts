// Unit majority for PostgresTenantStateAuditor (rule-testing rule 1/4).
// JUDGMENT CALL: same reasoning as postgres-tenant-license-store.test.ts's
// header comment — this task's brief names only an
// `.integration.test.ts` for this adapter, but adding a fake-pool unit test
// keeps this change's coverage unit-majority.

import { describe, expect, it } from "vitest";

import { PostgresTenantStateAuditor } from "./postgres-tenant-state-auditor.js";
import type { PgPool, PgPoolClient } from "./postgres-tenant-license-store.js";

function fakePool(rows: unknown[]): {
  pool: PgPool;
  calls: Array<{ sql: string; params?: unknown[] }>;
  released: boolean;
} {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const released = { value: false };
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows as never[] };
    },
    release: () => {
      released.value = true;
    },
  };
  return {
    pool: { connect: async () => client },
    calls,
    get released() {
      return released.value;
    },
  };
}

describe("PostgresTenantStateAuditor.listTenantIdsWithState", () => {
  it("returns the subset of tenant ids that have a row, as a Set", async () => {
    const { pool } = fakePool([{ tenant_id: "with-row" }]);
    const auditor = new PostgresTenantStateAuditor(pool);

    const result = await auditor.listTenantIdsWithState(["with-row", "without-row", "unrelated"]);

    expect(result).toEqual(new Set(["with-row"]));
  });

  it("calls the SECURITY DEFINER function with the full tenant id list as a single bound array parameter", async () => {
    const { pool, calls } = fakePool([]);
    const auditor = new PostgresTenantStateAuditor(pool);

    await auditor.listTenantIdsWithState(["a", "b", "c"]);

    expect(calls).toEqual([
      { sql: "SELECT tenant_id FROM licensing.tenant_ids_with_state($1)", params: [["a", "b", "c"]] },
    ]);
  });

  it("releases the connection after a successful call", async () => {
    const fake = fakePool([]);
    const auditor = new PostgresTenantStateAuditor(fake.pool);

    await auditor.listTenantIdsWithState([]);

    expect(fake.released).toBe(true);
  });

  it("releases the connection even when the query throws", async () => {
    let released = false;
    const client: PgPoolClient = {
      query: async () => {
        throw new Error("connection reset");
      },
      release: () => {
        released = true;
      },
    };
    const auditor = new PostgresTenantStateAuditor({ connect: async () => client });

    await expect(auditor.listTenantIdsWithState(["a"])).rejects.toThrow(/connection reset/);
    expect(released).toBe(true);
  });

  it("returns an empty Set when none of the requested tenant ids have a row", async () => {
    const { pool } = fakePool([]);
    const auditor = new PostgresTenantStateAuditor(pool);

    const result = await auditor.listTenantIdsWithState(["a", "b"]);

    expect(result).toEqual(new Set());
  });
});
