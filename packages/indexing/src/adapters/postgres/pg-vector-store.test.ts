// Unit coverage for PgVectorStore (rule-testing rule 1). Mirrors
// pg-document-store.test.ts's fake-pool convention. The real-DB proof
// (a real pgvector `vector` column actually accepting the formatted
// literal) lives in the one integration suite.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgVectorStore } from "./pg-vector-store.js";
import { NotImplementedUntilPhase4 } from "../../domain/errors.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("PgVectorStore.upsert", () => {
  it("inserts one embeddings row with the vector formatted as a bracketed literal", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgVectorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.upsert(TENANT_ID, "chunk", "chunk-1", [0.1, 0.2, 0.3], "test-model");

    const insert = calls.find((c) => /INSERT INTO embeddings/i.test(c.sql));
    expect(insert?.params).toEqual([TENANT_ID, "chunk", "chunk-1", "[0.1,0.2,0.3]", "test-model"]);
  });

  it("wraps the write in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgVectorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.upsert(TENANT_ID, "proposition", "prop-1", [1], "test-model");

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of writing", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgVectorStore(
      { default: pool },
      fakeTenantResolver({ ok: false, reason: "not_found" }),
    );

    await expect(store.upsert(TENANT_ID, "chunk", "c1", [1], "m")).rejects.toThrow(/not_found/);
  });
});

describe("PgVectorStore.search", () => {
  it("throws NotImplementedUntilPhase4 — declared this phase, not called until Phase 4", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgVectorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.search(TENANT_ID, [1], { sourceTypes: ["chunk"], limit: 5 })).rejects.toThrow(
      NotImplementedUntilPhase4,
    );
  });

  it("names the unimplemented method in the error message", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgVectorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.search(TENANT_ID, [1], { sourceTypes: ["chunk"], limit: 5 })).rejects.toThrow(
      'indexing/: "VectorStore.search" is declared this phase but its implementation ships in Phase 4',
    );
  });
});
