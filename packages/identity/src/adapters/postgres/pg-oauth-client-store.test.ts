// Unit tests for PgOAuthClientStore (rule-testing rule 4 — faked PgPool/
// PgPoolClient at the port boundary, never a real Postgres connection).
// Mirrors pg-api-key-store.test.ts/pg-webhook-token-issuer.test.ts.

import { describe, expect, it } from "vitest";

import type { RegisterOAuthClientInput } from "../../domain/oauth-client.js";
import { PgOAuthClientStore } from "./pg-oauth-client-store.js";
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

const NOW = "2026-01-01T00:00:00.000Z";

describe("PgOAuthClientStore.findByIssuerAndClientId", () => {
  it("maps a hit through identity.resolve_oauth_client, canonicalizing the issuer before querying", async () => {
    const client = fakeClient([
      { id: "record-1", tenant_id: "t-1", access_level: "internal", status: "active", created_at: NOW, updated_at: NOW },
    ]);
    const store = new PgOAuthClientStore(fakePool(client));

    const record = await store.findByIssuerAndClientId("https://idp.example.com/", "client-abc");

    expect(record).toEqual({
      id: "record-1",
      tenantId: "t-1",
      issuer: "https://idp.example.com",
      clientId: "client-abc",
      accessLevel: "internal",
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const selectCall = client.calls.find((call) => call.sql.includes("identity.resolve_oauth_client"));
    expect(selectCall?.params).toEqual(["https://idp.example.com", "client-abc"]);
    // BEGIN+SAVEPOINT+SET LOCAL ROLE (combined into one round trip,
    // code-review finding) / SELECT / COMMIT — the least-privilege role
    // switch (resolveWithRole, shared with PgApiKeyStore/PgWebhookTokenStore)
    // wraps the resolve-time SECURITY DEFINER call in an explicit
    // transaction, mirroring insert()'s own SET LOCAL app.tenant_id shape.
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN;", "SELECT", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("returns null on a miss", async () => {
    const client = fakeClient([]);
    const store = new PgOAuthClientStore(fakePool(client));

    await expect(store.findByIssuerAndClientId("https://idp.example.com", "unknown-client")).resolves.toBeNull();
    expect(client.released).toBe(true);
  });

  it("releases the connection even when the query throws", async () => {
    const client = fakeClient([]);
    client.query = async () => {
      throw new Error("connection lost");
    };
    const store = new PgOAuthClientStore(fakePool(client));

    await expect(store.findByIssuerAndClientId("https://idp.example.com", "client-abc")).rejects.toThrow("connection lost");
    expect(client.released).toBe(true);
  });

  it("falls back to the connection's ordinary role, still resolving successfully, when identity_resolution hasn't been provisioned (SQLSTATE 22023, verified against real Postgres — NOT 42704, code-review finding)", async () => {
    const client = fakeClient([
      { id: "record-1", tenant_id: "t-1", access_level: "internal", status: "active", created_at: NOW, updated_at: NOW },
    ]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.includes("SET LOCAL ROLE")) {
        const err = new Error('role "identity_resolution" does not exist') as Error & { code: string };
        err.code = "22023";
        throw err;
      }
      return { rows: sql.trim().startsWith("SELECT * FROM identity.resolve_oauth_client") ? ([{ id: "record-1", tenant_id: "t-1", access_level: "internal", status: "active", created_at: NOW, updated_at: NOW }] as never[]) : ([] as never[]) };
    };
    const store = new PgOAuthClientStore(fakePool(client));

    const record = await store.findByIssuerAndClientId("https://idp.example.com", "client-abc");

    expect(record?.id).toBe("record-1");
    // ROLLBACK TO SAVEPOINT undoes only the failed SET LOCAL ROLE — the
    // transaction stays open for the SELECT/COMMIT that follow (code-review
    // finding: without a savepoint, Postgres aborts the whole transaction on
    // any statement error, so the SELECT would throw 25P02 instead). 4 round
    // trips (combined BEGIN+SAVEPOINT+SET LOCAL ROLE, then ROLLBACK TO
    // SAVEPOINT, SELECT, COMMIT), not 6.
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN;", "ROLLBACK", "SELECT", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("rethrows (never falls back) when SET LOCAL ROLE fails for a reason other than the role being unprovisioned", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.includes("SET LOCAL ROLE")) {
        const err = new Error("permission denied to set role") as Error & { code: string };
        err.code = "42501";
        throw err;
      }
      return { rows: [] as never[] };
    };
    const store = new PgOAuthClientStore(fakePool(client));

    await expect(store.findByIssuerAndClientId("https://idp.example.com", "client-abc")).rejects.toThrow("permission denied to set role");
    expect(client.released).toBe(true);
  });
});

describe("PgOAuthClientStore.recordVerificationFailure", () => {
  it("issues the UPDATE under SET LOCAL app.tenant_id, keyed by id", async () => {
    const client = fakeClient([]);
    const store = new PgOAuthClientStore(fakePool(client));

    await store.recordVerificationFailure("record-1", "t-1", "signature invalid");

    const updateCall = client.calls.find((call) => call.sql.includes("UPDATE identity.oauth_client"));
    expect(updateCall?.params).toEqual(["record-1", "signature invalid"]);
    // BEGIN / SET LOCAL app.tenant_id / UPDATE / COMMIT — same
    // withTenantConnection shape as insert() (code-review finding: this
    // previously ran as a bare, unscoped UPDATE, which throws outright
    // against identity.oauth_client's FORCE ROW LEVEL SECURITY policy).
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "UPDATE", "COMMIT"]);
    expect(client.released).toBe(true);
  });
});

describe("PgOAuthClientStore.insert (OAuthClientWriter)", () => {
  const INPUT: RegisterOAuthClientInput = {
    tenantId: "t-1",
    issuer: "https://idp.example.com/",
    clientId: "client-abc",
    accessLevel: "internal",
    proofToken: "irrelevant-at-this-layer",
  };

  it("inserts under SET LOCAL app.tenant_id, canonicalizing the issuer, and returns the created record", async () => {
    const client = fakeClient([
      { id: "record-1", tenant_id: "t-1", issuer: "https://idp.example.com", client_id: "client-abc", access_level: "internal", status: "active", created_at: NOW, updated_at: NOW },
    ]);
    const store = new PgOAuthClientStore(fakePool(client));

    const result = await store.insert(INPUT);

    expect(result).toEqual({
      ok: true,
      record: {
        id: "record-1",
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        accessLevel: "internal",
        status: "active",
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    const insertCall = client.calls.find((call) => call.sql.includes("INSERT INTO identity.oauth_client"));
    expect(insertCall?.params).toEqual(["t-1", "https://idp.example.com", "client-abc", "internal"]);
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
  });

  it("maps a UNIQUE(issuer, client_id) violation to a typed conflict outcome, never a raw throw", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.trim().startsWith("INSERT")) {
        const err = new Error("duplicate key value violates unique constraint") as Error & { code: string };
        err.code = "23505";
        throw err;
      }
      return { rows: [] as never[] };
    };
    const store = new PgOAuthClientStore(fakePool(client));

    await expect(store.insert(INPUT)).resolves.toEqual({ ok: false, reason: "conflict" });
  });

  it("rethrows a non-unique-violation error rather than mapping it to conflict", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.trim().startsWith("INSERT")) {
        throw new Error("connection reset");
      }
      return { rows: [] as never[] };
    };
    const store = new PgOAuthClientStore(fakePool(client));

    await expect(store.insert(INPUT)).rejects.toThrow("connection reset");
  });
});
