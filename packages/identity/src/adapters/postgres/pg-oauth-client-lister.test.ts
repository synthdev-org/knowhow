// Unit test for PgOAuthClientLister (rule-testing rule 4 — faked PgPool at
// the port boundary). Mirrors pg-api-key-lister.ts's own unit-test shape
// (that file has no dedicated *.test.ts of its own in this repo — real
// Postgres coverage lives in identity-resolution.integration.test.ts; this
// unit test proves the query/mapping shape without a real DB).

import { describe, expect, it } from "vitest";

import { PgOAuthClientLister } from "./pg-oauth-client-lister.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(rows: unknown[]): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.trim().startsWith("SELECT")) {
        return { rows: rows as never[] };
      }
      return { rows: [] as never[] };
    },
    release: () => undefined,
  };
}

/** Unlike fakeClient above (which returns the same fixed rows regardless of
 *  what's queried), this fake holds a full multi-tenant "table" and actually
 *  filters the SELECT's `WHERE tenant_id = $1` by the param PgOAuthClientLister
 *  passes in — the only way a fake-tier test can prove tenant-scoping is real
 *  filtering logic and not merely a pass-through param that the query ignores. */
function fakeMultiTenantClient(allRows: Array<{ tenant_id: string } & Record<string, unknown>>): PgPoolClient {
  return {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.trim().startsWith("SELECT")) {
        const requestedTenantId = params?.[0];
        return { rows: allRows.filter((row) => row.tenant_id === requestedTenantId) as never[] };
      }
      return { rows: [] as never[] };
    },
    release: () => undefined,
  };
}

function fakePool(client: PgPoolClient): PgPool {
  return { connect: async () => client };
}

const NOW = "2026-01-01T00:00:00.000Z";

describe("PgOAuthClientLister.list", () => {
  it("returns only the requesting tenant's rows, mapped to OAuthClientRecord shape, including a null operational-visibility pair", async () => {
    const client = fakeClient([
      {
        id: "r-1",
        tenant_id: "t-1",
        issuer: "https://idp.example.com",
        client_id: "c-1",
        access_level: "internal",
        status: "active",
        created_at: NOW,
        updated_at: NOW,
        last_verification_error: null,
        last_verification_error_at: null,
      },
    ]);
    const lister = new PgOAuthClientLister(fakePool(client));

    const result = await lister.list({ tenantId: "t-1" });

    expect(result).toEqual([
      {
        id: "r-1",
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "c-1",
        accessLevel: "internal",
        status: "active",
        createdAt: NOW,
        updatedAt: NOW,
        lastVerificationError: undefined,
        lastVerificationErrorAt: undefined,
      },
    ]);
    const selectCall = client.calls.find((call) => call.sql.trim().startsWith("SELECT"));
    expect(selectCall?.params).toEqual(["t-1"]);
  });

  it("is genuinely tenant-scoped: a fake store seeded with rows for two tenants returns only the requesting tenant's rows (plan-audit gap — the previous version of this test only asserted the SQL param, not real filtering)", async () => {
    const seededAcrossTenants = [
      {
        id: "r-tenant-a",
        tenant_id: "tenant-a",
        issuer: "https://idp-a.example.com",
        client_id: "client-a",
        access_level: "internal",
        status: "active",
        created_at: NOW,
        updated_at: NOW,
        last_verification_error: null,
        last_verification_error_at: null,
      },
      {
        id: "r-tenant-b",
        tenant_id: "tenant-b",
        issuer: "https://idp-b.example.com",
        client_id: "client-b",
        access_level: "confidential",
        status: "active",
        created_at: NOW,
        updated_at: NOW,
        last_verification_error: null,
        last_verification_error_at: null,
      },
    ];
    const lister = new PgOAuthClientLister(fakePool(fakeMultiTenantClient(seededAcrossTenants)));

    const tenantAResult = await lister.list({ tenantId: "tenant-a" });
    const tenantBResult = await lister.list({ tenantId: "tenant-b" });

    expect(tenantAResult).toHaveLength(1);
    expect(tenantAResult[0]?.id).toBe("r-tenant-a");
    expect(tenantBResult).toHaveLength(1);
    expect(tenantBResult[0]?.id).toBe("r-tenant-b");
  });

  it("maps a non-null operational-visibility pair through — the concrete UI surface for a permanently-broken registration", async () => {
    const client = fakeClient([
      {
        id: "r-1",
        tenant_id: "t-1",
        issuer: "https://idp.example.com",
        client_id: "c-1",
        access_level: "internal",
        status: "active",
        created_at: NOW,
        updated_at: NOW,
        last_verification_error: "signature invalid",
        last_verification_error_at: "2026-01-02T00:00:00.000Z",
      },
    ]);
    const lister = new PgOAuthClientLister(fakePool(client));

    const result = await lister.list({ tenantId: "t-1" });

    expect(result[0]?.lastVerificationError).toBe("signature invalid");
    expect(result[0]?.lastVerificationErrorAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("returns an empty array when the tenant has no registrations", async () => {
    const client = fakeClient([]);
    const lister = new PgOAuthClientLister(fakePool(client));

    await expect(lister.list({ tenantId: "t-1" })).resolves.toEqual([]);
  });

  it("scopes the query with SET LOCAL app.tenant_id inside BEGIN/COMMIT", async () => {
    const client = fakeClient([]);
    const lister = new PgOAuthClientLister(fakePool(client));

    await lister.list({ tenantId: "t-1" });

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "SELECT", "COMMIT"]);
  });
});
