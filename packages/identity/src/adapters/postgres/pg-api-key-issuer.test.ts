// Unit test for PgApiKeyIssuer (rule-testing rule 4 — faked PgPool/
// PgPoolClient at the port boundary, never a real Postgres connection).

import { describe, expect, it } from "vitest";

import { hashApiKeyToken } from "../../domain/hash-token.js";
import { PgApiKeyIssuer } from "./pg-api-key-issuer.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(insertedId: string): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("INSERT INTO identity.api_key")) {
        return { rows: [{ id: insertedId }] as never[] };
      }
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

describe("PgApiKeyIssuer.issue default scopes", () => {
  it("stores normalized defaultScopes as the fifth bound parameter, null when absent", async () => {
    const client = fakeClient("key-1");
    const issuer = new PgApiKeyIssuer(fakePool(client));
    await issuer.issue({ tenantId: "t-1", accessLevel: "internal", subject: "s", defaultScopes: [" project:a "] });
    await issuer.issue({ tenantId: "t-1", accessLevel: "internal", subject: "s" });
    const inserts = client.calls.filter((c) => c.sql.includes("INSERT INTO identity.api_key"));
    expect(inserts.map((c) => c.params?.[4])).toEqual([["project:a"], null]);
  });

  it("rejects an invalid set before any connection is used", async () => {
    const client = fakeClient("key-1");
    const issuer = new PgApiKeyIssuer(fakePool(client));
    await expect(issuer.issue({ tenantId: "t-1", accessLevel: "internal", subject: "s", defaultScopes: [] })).rejects.toThrow(/defaultScopes/);
    expect(client.calls).toEqual([]);
  });
});

describe("PgApiKeyIssuer.issue", () => {
  it("generates a raw token, hashes it, inserts a row under SET LOCAL app.tenant_id, and returns the raw token", async () => {
    const client = fakeClient("key-1");
    const issuer = new PgApiKeyIssuer(fakePool(client));

    const result = await issuer.issue({ tenantId: "t-1", accessLevel: "internal", subject: "svc-a" });

    expect(result.id).toBe("key-1");
    expect(result.tenantId).toBe("t-1");
    expect(result.accessLevel).toBe("internal");
    expect(result.subject).toBe("svc-a");
    expect(typeof result.token).toBe("string");
    expect(result.token.length).toBeGreaterThan(0);

    // The invariant this adapter is the single producer of: the stored hash
    // must equal hashApiKeyToken(the raw token actually returned).
    const insertCall = client.calls.find((call) => call.sql.includes("INSERT INTO identity.api_key"));
    expect(insertCall?.params?.[0]).toBe("t-1");
    expect(insertCall?.params?.[1]).toEqual(hashApiKeyToken(result.token));
    expect(insertCall?.params?.[2]).toBe("internal");
    expect(insertCall?.params?.[3]).toBe("svc-a");

    // SET LOCAL app.tenant_id ran before the INSERT, on the same connection,
    // inside BEGIN/COMMIT.
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(client.calls[1]?.params).toEqual(["t-1"]);

    expect(client.released).toBe(true);
  });

  it("generates a different random token on every call", async () => {
    const issuerA = new PgApiKeyIssuer(fakePool(fakeClient("key-a")));
    const issuerB = new PgApiKeyIssuer(fakePool(fakeClient("key-b")));

    const [a, b] = await Promise.all([
      issuerA.issue({ tenantId: "t-1", accessLevel: "public", subject: "svc-a" }),
      issuerB.issue({ tenantId: "t-1", accessLevel: "public", subject: "svc-b" }),
    ]);

    expect(a.token).not.toBe(b.token);
  });

  it("rolls back and releases the connection if the insert unexpectedly returns no row", async () => {
    const client = fakeClient("unused");
    // Force the INSERT branch to return no row.
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      return { rows: [] as never[] };
    };
    const issuer = new PgApiKeyIssuer(fakePool(client));

    await expect(issuer.issue({ tenantId: "t-1", accessLevel: "public", subject: "svc-a" })).rejects.toThrow(
      /returned no row/,
    );

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });
});
