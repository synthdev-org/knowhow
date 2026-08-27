// Unit test for PgWebhookTokenIssuer (rule-testing rule 4 — faked PgPool/
// PgPoolClient at the port boundary, never a real Postgres connection).
// Mirrors pg-api-key-issuer.test.ts exactly.

import { describe, expect, it } from "vitest";

import { hashWebhookToken } from "../../domain/hash-token.js";
import { PgWebhookTokenIssuer } from "./pg-webhook-token-issuer.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(insertedId: string): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("INSERT INTO identity.webhook_token")) {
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

describe("PgWebhookTokenIssuer.issue", () => {
  it("generates a raw token, hashes it, inserts a row under SET LOCAL app.tenant_id, and returns the raw token", async () => {
    const client = fakeClient("token-1");
    const issuer = new PgWebhookTokenIssuer(fakePool(client));

    const result = await issuer.issue({ tenantId: "t-1", containerId: "c-1" });

    expect(result.id).toBe("token-1");
    expect(result.tenantId).toBe("t-1");
    expect(result.containerId).toBe("c-1");
    expect(typeof result.token).toBe("string");
    expect(result.token.length).toBeGreaterThan(0);

    // The invariant this adapter is the single producer of: the stored hash
    // must equal hashWebhookToken(the raw token actually returned).
    const insertCall = client.calls.find((call) => call.sql.includes("INSERT INTO identity.webhook_token"));
    expect(insertCall?.params?.[0]).toBe("t-1");
    expect(insertCall?.params?.[1]).toEqual(hashWebhookToken(result.token));
    expect(insertCall?.params?.[2]).toBe("c-1");

    // SET LOCAL app.tenant_id ran before the INSERT, on the same connection,
    // inside BEGIN/COMMIT.
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(client.calls[1]?.params).toEqual(["t-1"]);

    expect(client.released).toBe(true);
  });

  it("generates a different random token on every call", async () => {
    const issuerA = new PgWebhookTokenIssuer(fakePool(fakeClient("token-a")));
    const issuerB = new PgWebhookTokenIssuer(fakePool(fakeClient("token-b")));

    const [a, b] = await Promise.all([
      issuerA.issue({ tenantId: "t-1", containerId: "c-a" }),
      issuerB.issue({ tenantId: "t-1", containerId: "c-b" }),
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
    const issuer = new PgWebhookTokenIssuer(fakePool(client));

    await expect(issuer.issue({ tenantId: "t-1", containerId: "c-1" })).rejects.toThrow(
      /returned no row/,
    );

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });
});
