// Unit test for PgOAuthClientRevoker (rule-testing rule 4 — faked PgPool at
// the port boundary). Mirrors pg-api-key-revoker.ts's shape.

import { describe, expect, it } from "vitest";

import { PgOAuthClientRevoker } from "./pg-oauth-client-revoker.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] as never[] };
    },
    release: () => undefined,
  };
}

function fakePool(client: PgPoolClient): PgPool {
  return { connect: async () => client };
}

describe("PgOAuthClientRevoker.revoke", () => {
  it("issues an UPDATE scoped by tenantId and id, inside SET LOCAL app.tenant_id/BEGIN/COMMIT", async () => {
    const client = fakeClient();
    const revoker = new PgOAuthClientRevoker(fakePool(client));

    await revoker.revoke({ tenantId: "t-1", id: "record-1" });

    const updateCall = client.calls.find((call) => call.sql.includes("UPDATE identity.oauth_client"));
    expect(updateCall?.params).toEqual(["t-1", "record-1"]);
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "UPDATE", "COMMIT"]);
  });

  it("resolves without error for an already-revoked or unknown id (idempotent by construction)", async () => {
    const client = fakeClient();
    const revoker = new PgOAuthClientRevoker(fakePool(client));

    await expect(revoker.revoke({ tenantId: "t-1", id: "record-1" })).resolves.toBeUndefined();
    await expect(revoker.revoke({ tenantId: "t-1", id: "record-1" })).resolves.toBeUndefined();
  });
});
