// Unit test for PgApiKeyRevoker (rule-testing rule 4 — faked PgPool/
// PgPoolClient at the port boundary, never a real Postgres connection).

import { describe, expect, it } from "vitest";

import { PgApiKeyRevoker } from "./pg-api-key-revoker.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] as never[] };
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

describe("PgApiKeyRevoker.revoke", () => {
  it("updates the key's status to revoked under SET LOCAL app.tenant_id", async () => {
    const client = fakeClient();
    const revoker = new PgApiKeyRevoker(fakePool(client));

    await revoker.revoke({ tenantId: "t-1", keyId: "key-1" });

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "UPDATE", "COMMIT"]);
    expect(client.calls[1]?.params).toEqual(["t-1"]);
    const updateCall = client.calls.find((call) => call.sql.includes("UPDATE identity.api_key"));
    expect(updateCall?.params).toEqual(["t-1", "key-1"]);

    expect(client.released).toBe(true);
  });

  it("succeeds silently (idempotent) when zero rows are affected — unknown or already-revoked key", async () => {
    // The fake UPDATE returns no rows either way (an UPDATE without RETURNING
    // never returns rows); the point under test is that no error is thrown.
    const client = fakeClient();
    const revoker = new PgApiKeyRevoker(fakePool(client));

    await expect(revoker.revoke({ tenantId: "t-1", keyId: "unknown-key" })).resolves.toBeUndefined();
    expect(client.released).toBe(true);
  });

  it("rolls back and releases the connection if the update throws", async () => {
    const client = fakeClient();
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.includes("UPDATE identity.api_key")) {
        throw new Error("boom");
      }
      return { rows: [] as never[] };
    };
    const revoker = new PgApiKeyRevoker(fakePool(client));

    await expect(revoker.revoke({ tenantId: "t-1", keyId: "key-1" })).rejects.toThrow(/boom/);

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "UPDATE", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });
});
