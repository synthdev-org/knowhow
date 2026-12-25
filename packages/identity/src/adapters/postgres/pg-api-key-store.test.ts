// Unit majority for identity/'s PgApiKeyStore (rule-testing rule 1 — new
// logic requires a unit test in the same change, no exceptions for small
// functions with a branch). Exercises findByTokenHash's row-mapping
// (snake_case SQL columns -> the camelCase ApiKeyRecord DTO), its null-row
// -> null return path, and the resolveWithRole least-privilege role switch
// (code-review finding: this store previously ran a bare, unscoped
// pool.query() that never actually exercised infra/ansible's
// identity_resolution grant) against a faked `PgPool`/`PgPoolClient` — the
// port boundary (rule-testing rule 4) — never a real Postgres connection.
// resolveWithRole's own savepoint-fallback branching is unit-tested directly
// in resolve-with-role.test.ts; this file only asserts this store wires it
// correctly.

import { describe, expect, it } from "vitest";

import { PgApiKeyStore } from "./pg-api-key-store.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(rows: unknown[]): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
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

describe("PgApiKeyStore.findByTokenHash", () => {
  it("maps a resolved row's snake_case columns to the camelCase ApiKeyRecord shape", async () => {
    const client = fakeClient([
      {
        tenant_id: "11111111-1111-1111-1111-111111111111",
        access_level: "internal",
        subject: "svc-a",
        status: "active",
      },
    ]);
    const store = new PgApiKeyStore(fakePool(client));

    await expect(store.findByTokenHash(Buffer.from("token-hash-a"))).resolves.toEqual({
      tenantId: "11111111-1111-1111-1111-111111111111",
      accessLevel: "internal",
      subject: "svc-a",
      status: "active",
    });
  });

  it("maps a revoked key's status through unchanged, leaving the revoked -> unauthenticated rule to ApiKeyResolver", async () => {
    const client = fakeClient([
      {
        tenant_id: "22222222-2222-2222-2222-222222222222",
        access_level: "public",
        subject: "svc-b",
        status: "revoked",
      },
    ]);
    const store = new PgApiKeyStore(fakePool(client));

    await expect(store.findByTokenHash(Buffer.from("token-hash-b"))).resolves.toEqual({
      tenantId: "22222222-2222-2222-2222-222222222222",
      accessLevel: "public",
      subject: "svc-b",
      status: "revoked",
    });
  });

  it("maps default_scopes to defaultScopes only when the column is non-null", async () => {
    const row = { tenant_id: "t", access_level: "internal", subject: "s", status: "active" };
    const withDefault = new PgApiKeyStore(fakePool(fakeClient([{ ...row, default_scopes: ["project:a"] }])));
    const without = new PgApiKeyStore(fakePool(fakeClient([{ ...row, default_scopes: null }])));
    await expect(withDefault.findByTokenHash(Buffer.from("h"))).resolves.toMatchObject({ defaultScopes: ["project:a"] });
    expect(await without.findByTokenHash(Buffer.from("h"))).not.toHaveProperty("defaultScopes");
  });

  it("returns null when no row matches the token hash", async () => {
    const store = new PgApiKeyStore(fakePool(fakeClient([])));

    await expect(store.findByTokenHash(Buffer.from("unknown-token-hash"))).resolves.toBeNull();
  });

  it("sends the resolve_api_key SECURITY DEFINER SQL with the token hash as the sole bound parameter, under the identity_resolution role", async () => {
    const client = fakeClient([]);
    const store = new PgApiKeyStore(fakePool(client));
    const tokenHash = Buffer.from("token-hash-c");

    await store.findByTokenHash(tokenHash);

    // Exact SQL text: proves the query goes through
    // `identity.resolve_api_key`, never a direct SELECT on the base table
    // (the whole point of the SECURITY DEFINER indirection this class's
    // header comment documents).
    const selectCall = client.calls.find((call) => call.sql.includes("identity.resolve_api_key"));
    expect(selectCall).toEqual({ sql: "SELECT * FROM identity.resolve_api_key($1)", params: [tokenHash] });
    // BEGIN+SAVEPOINT+SET LOCAL ROLE (combined into one round trip,
    // code-review finding) / SELECT / COMMIT — the least-privilege role
    // switch that makes grant-identity-resolution.sql.j2's EXECUTE-only/
    // no-SELECT grant structurally meaningful for this store's real runtime
    // queries.
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN;", "SELECT", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("still resolves successfully, falling back to the connection's ordinary role, when identity_resolution hasn't been provisioned (SQLSTATE 22023, verified against real Postgres — NOT 42704, code-review finding)", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.includes("SET LOCAL ROLE")) {
        const err = new Error('role "identity_resolution" does not exist') as Error & { code: string };
        err.code = "22023";
        throw err;
      }
      if (sql.trim().startsWith("SELECT")) {
        return {
          rows: [
            { tenant_id: "t-1", access_level: "internal", subject: "svc-a", status: "active" },
          ] as never[],
        };
      }
      return { rows: [] as never[] };
    };
    const store = new PgApiKeyStore(fakePool(client));

    await expect(store.findByTokenHash(Buffer.from("token-hash-d"))).resolves.toEqual({
      tenantId: "t-1",
      accessLevel: "internal",
      subject: "svc-a",
      status: "active",
    });
    expect(client.released).toBe(true);
  });
});
