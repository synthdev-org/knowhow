// Unit majority for PostgresTenantLicenseStore (rule-testing rule 1 — new
// logic requires a unit test in the same change; rule 4 — fakes at the port
// boundary, never a real Postgres connection). JUDGMENT CALL: this task's
// brief only names an `.integration.test.ts` for this adapter, but the
// class has real branching (row mapping, the assertTenantContext guard,
// commit-vs-rollback) that identity/'s equivalent adapters
// (PgApiKeyIssuer.test.ts) cover with exactly this fake-pool shape — adding
// it here keeps this change's test pyramid unit-majority rather than
// integration-only, per rule-testing.md's mandatory pyramid shape.

import { describe, expect, it } from "vitest";

import { RlsTenantMismatchError } from "../../domain/errors.js";
import type { PgPool, PgPoolClient } from "./postgres-tenant-license-store.js";
import { PostgresTenantLicenseStore } from "./postgres-tenant-license-store.js";

function fakeClient(
  queryImpl: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>,
): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      const { rows } = await queryImpl(sql, params);
      // `never[]` is assignable to any `T[]` the real generic `query<T>`
      // signature is called with — same trick identity/'s own fake clients
      // use (see pg-api-key-issuer.test.ts's fakeClient).
      return { rows: rows as never[] };
    },
    release: () => {
      client.released = true;
    },
  };
  return client;
}

function fakePool(client: PgPoolClient): PgPool {
  return { connect: async () => client };
}

/** A well-behaved fake: `set_config`/`current_setting` round-trip the
 * tenant id it was given, as a real Postgres session would. */
function wellBehavedQuery(tenantId: string, stateRows: unknown[]) {
  return async (sql: string) => {
    if (sql.includes("current_setting")) {
      return { rows: [{ t: tenantId }] };
    }
    if (sql.includes("SELECT not_valid_since")) {
      return { rows: stateRows };
    }
    return { rows: [] };
  };
}

describe("PostgresTenantLicenseStore.read", () => {
  it("returns null when no row matches the tenant, after a well-formed BEGIN/SET/COMMIT sequence", async () => {
    const client = fakeClient(wellBehavedQuery("tenant-a", []));
    const store = new PostgresTenantLicenseStore(fakePool(client));

    await expect(store.read("tenant-a")).resolves.toBeNull();

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "SELECT",
      "SELECT",
      "COMMIT",
    ]);
    expect(client.released).toBe(true);
  });

  it("maps a persisted row's snake_case columns to the camelCase PersistedTenantState shape", async () => {
    const since = "2026-01-01T00:00:00.000Z";
    const client = fakeClient(
      wellBehavedQuery("tenant-a", [{ not_valid_since: since, not_valid_reason: "trial_expired" }]),
    );
    const store = new PostgresTenantLicenseStore(fakePool(client));

    await expect(store.read("tenant-a")).resolves.toEqual({
      notValidSince: new Date(since),
      notValidReason: "trial_expired",
    });
  });

  it("throws RlsTenantMismatchError and rolls back when the session's app.tenant_id does not match the requested tenant", async () => {
    const client = fakeClient(wellBehavedQuery("tenant-OTHER", []));
    const store = new PostgresTenantLicenseStore(fakePool(client));

    await expect(store.read("tenant-a")).rejects.toBeInstanceOf(RlsTenantMismatchError);

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "SELECT",
      "ROLLBACK",
    ]);
    expect(client.released).toBe(true);
  });

  it("throws RlsTenantMismatchError when the session's app.tenant_id was never set (null)", async () => {
    const client = fakeClient(async (sql) => {
      if (sql.includes("current_setting")) {
        return { rows: [{ t: null }] };
      }
      return { rows: [] };
    });
    const store = new PostgresTenantLicenseStore(fakePool(client));

    await expect(store.read("tenant-a")).rejects.toBeInstanceOf(RlsTenantMismatchError);
    expect(client.released).toBe(true);
  });

  it("rolls back and releases the connection when the state query itself throws", async () => {
    const client = fakeClient(async (sql) => {
      if (sql.includes("current_setting")) {
        return { rows: [{ t: "tenant-a" }] };
      }
      if (sql.includes("SELECT not_valid_since")) {
        throw new Error("connection reset");
      }
      return { rows: [] };
    });
    const store = new PostgresTenantLicenseStore(fakePool(client));

    await expect(store.read("tenant-a")).rejects.toThrow(/connection reset/);
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0]).at(-1)).toBe("ROLLBACK");
    expect(client.released).toBe(true);
  });
});

describe("PostgresTenantLicenseStore.write", () => {
  it("sends an upsert with the tenant id and state fields under SET LOCAL app.tenant_id, then commits", async () => {
    const client = fakeClient(wellBehavedQuery("tenant-a", []));
    const store = new PostgresTenantLicenseStore(fakePool(client));
    const since = new Date("2026-02-01T00:00:00.000Z");

    await store.write("tenant-a", { notValidSince: since, notValidReason: "subscription_lapsed" });

    const insertCall = client.calls.find((call) => call.sql.includes("INSERT INTO licensing.tenant_state"));
    expect(insertCall?.params).toEqual(["tenant-a", since, "subscription_lapsed"]);
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "SELECT",
      "INSERT",
      "COMMIT",
    ]);
    expect(client.calls[1]?.params).toEqual(["tenant-a"]);
    expect(client.released).toBe(true);
  });

  it("throws RlsTenantMismatchError and never issues the write when the session tenant mismatches", async () => {
    const client = fakeClient(wellBehavedQuery("tenant-OTHER", []));
    const store = new PostgresTenantLicenseStore(fakePool(client));

    await expect(
      store.write("tenant-a", { notValidSince: null, notValidReason: null }),
    ).rejects.toBeInstanceOf(RlsTenantMismatchError);

    expect(client.calls.some((call) => call.sql.includes("INSERT INTO licensing.tenant_state"))).toBe(false);
    expect(client.released).toBe(true);
  });
});
