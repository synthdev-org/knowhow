// Unit majority for identity/'s PgWikiIngressStore (rule-testing rule 1 — new
// logic requires a unit test in the same change). Exercises
// findByIngressKey's row-mapping (snake_case SQL columns -> the camelCase
// WikiIngressRecord DTO), the null-secret_hash (ungated) case, and the
// null-row -> null return path against a faked `PgClient` — the port
// boundary (rule-testing rule 4: fakes/mocks only at ports) — never a real
// Postgres connection. Exact template: pg-api-key-store.test.ts.

import { describe, expect, it } from "vitest";

import { PgWikiIngressStore } from "./pg-wiki-ingress-store.js";
import type { PgClient } from "./pg-client.js";

function fakeClient(rows: unknown[]): PgClient {
  return {
    query: async () => ({ rows: rows as never[] }),
  };
}

// Captures the exact SQL text and bound parameters passed to `PgClient.query`
// so tests can assert on them directly — the interaction itself is the
// contract here (rule-testing rule 2's carve-out): this adapter's entire job
// is translating `findByIngressKey(ingressKey)` into the right SQL/params
// pair sent through the `PgClient` port, so failing to check what actually
// crossed that boundary would leave the translation itself untested.
// Exact template: pg-api-key-store.test.ts's `capturingClient`.
function capturingClient(rows: unknown[]): {
  client: PgClient;
  calls: { sql: string; params: unknown[] | undefined }[];
} {
  const calls: { sql: string; params: unknown[] | undefined }[] = [];
  const client: PgClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows as never[] };
    },
  };
  return { client, calls };
}

describe("PgWikiIngressStore.findByIngressKey", () => {
  it("maps a resolved gated row's snake_case columns to the camelCase WikiIngressRecord shape", async () => {
    const secretHash = Buffer.from("stored-secret-hash");
    const store = new PgWikiIngressStore(
      fakeClient([
        {
          tenant_id: "11111111-1111-1111-1111-111111111111",
          secret_hash: secretHash,
          status: "active",
        },
      ]),
    );

    await expect(store.findByIngressKey("acme")).resolves.toEqual({
      tenantId: "11111111-1111-1111-1111-111111111111",
      secretHash,
      status: "active",
    });
  });

  it("maps an ungated row's null secret_hash through unchanged", async () => {
    const store = new PgWikiIngressStore(
      fakeClient([
        {
          tenant_id: "22222222-2222-2222-2222-222222222222",
          secret_hash: null,
          status: "active",
        },
      ]),
    );

    await expect(store.findByIngressKey("public-tenant")).resolves.toEqual({
      tenantId: "22222222-2222-2222-2222-222222222222",
      secretHash: null,
      status: "active",
    });
  });

  it("maps a revoked ingress's status through unchanged, leaving the revoked -> unauthenticated rule to WikiRequestResolver", async () => {
    const store = new PgWikiIngressStore(
      fakeClient([
        {
          tenant_id: "33333333-3333-3333-3333-333333333333",
          secret_hash: null,
          status: "revoked",
        },
      ]),
    );

    await expect(store.findByIngressKey("retired-tenant")).resolves.toEqual({
      tenantId: "33333333-3333-3333-3333-333333333333",
      secretHash: null,
      status: "revoked",
    });
  });

  it("returns null when no row matches the ingress key", async () => {
    const store = new PgWikiIngressStore(fakeClient([]));

    await expect(store.findByIngressKey("unknown-tenant")).resolves.toBeNull();
  });

  it("sends the resolve_wiki_ingress SECURITY DEFINER SQL with the ingress key as the sole bound parameter", async () => {
    const { client, calls } = capturingClient([]);
    const store = new PgWikiIngressStore(client);

    await store.findByIngressKey("acme");

    // Exact SQL text: proves the query goes through
    // `identity.resolve_wiki_ingress`, never a direct SELECT on the base
    // table (the whole point of the SECURITY DEFINER indirection this
    // class's header comment documents).
    expect(calls).toEqual([
      { sql: "SELECT * FROM identity.resolve_wiki_ingress($1)", params: ["acme"] },
    ]);
  });

  it("does not send any extra bound parameters beyond the ingress key", async () => {
    const { client, calls } = capturingClient([]);
    const store = new PgWikiIngressStore(client);

    await store.findByIngressKey("acme");

    expect(calls[0]?.params).toHaveLength(1);
    expect(calls[0]?.params?.[0]).toBe("acme");
  });
});
