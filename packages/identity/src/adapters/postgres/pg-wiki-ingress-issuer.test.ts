// Unit test for PgWikiIngressIssuer (rule-testing rule 4 — faked PgPool/
// PgPoolClient at the port boundary, never a real Postgres connection).
// Exact template: pg-api-key-issuer.test.ts.

import { describe, expect, it } from "vitest";

import { hashWikiSharedSecret } from "../../domain/hash-token.js";
import { PgWikiIngressIssuer } from "./pg-wiki-ingress-issuer.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(insertedId: string): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("INSERT INTO identity.wiki_ingress")) {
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

describe("PgWikiIngressIssuer.provision", () => {
  it("hashes a given sharedSecret, inserts a row under SET LOCAL app.tenant_id, and returns the plain DTO", async () => {
    const client = fakeClient("ingress-1");
    const issuer = new PgWikiIngressIssuer(fakePool(client));

    const result = await issuer.provision({ tenantId: "t-1", ingressKey: "acme", sharedSecret: "s3cr3t" });

    expect(result).toEqual({ id: "ingress-1", tenantId: "t-1", ingressKey: "acme" });

    const insertCall = client.calls.find((call) => call.sql.includes("INSERT INTO identity.wiki_ingress"));
    expect(insertCall?.params?.[0]).toBe("t-1");
    expect(insertCall?.params?.[1]).toBe("acme");
    expect(insertCall?.params?.[2]).toEqual(hashWikiSharedSecret("s3cr3t"));

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(client.calls[1]?.params).toEqual(["t-1"]);
    expect(client.released).toBe(true);
  });

  it("stores a NULL secret_hash (ungated wiki) when no sharedSecret is given", async () => {
    const client = fakeClient("ingress-2");
    const issuer = new PgWikiIngressIssuer(fakePool(client));

    await issuer.provision({ tenantId: "t-1", ingressKey: "public-tenant" });

    const insertCall = client.calls.find((call) => call.sql.includes("INSERT INTO identity.wiki_ingress"));
    expect(insertCall?.params?.[2]).toBeNull();
  });

  it("rolls back and releases the connection if the insert unexpectedly returns no row", async () => {
    const client = fakeClient("unused");
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      return { rows: [] as never[] };
    };
    const issuer = new PgWikiIngressIssuer(fakePool(client));

    await expect(issuer.provision({ tenantId: "t-1", ingressKey: "acme" })).rejects.toThrow(/returned no row/);

    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "INSERT", "ROLLBACK"]);
    expect(client.released).toBe(true);
  });
});
