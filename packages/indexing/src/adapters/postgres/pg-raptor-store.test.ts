// Unit coverage for PgRaptorStore (rule-testing rule 1), mirroring
// pg-vector-store.test.ts's / pg-document-store.test.ts's fake-pool
// convention. The real-DB proof (real joins, real RLS, a real `vector`
// column round-tripping through `parseVectorLiteral`) lives in the one
// integration suite (postgres-adapters.integration.test.ts).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { SummaryWrite } from "../../domain/dtos.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgRaptorStore } from "./pg-raptor-store.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("PgRaptorStore.loadChunkVectors", () => {
  it("parses the vector literal back into number[] and sets chunkIds to [id]", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [
          { id: "chunk-1", content: "hello", embedding: "[0.1,0.2,0.3]", sensitivity: "internal" },
        ] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const members = await store.loadChunkVectors(TENANT_ID);

    expect(members).toEqual([
      { id: "chunk-1", content: "hello", embedding: [0.1, 0.2, 0.3], sensitivity: "internal", chunkIds: ["chunk-1"] },
    ]);
  });

  it("scopes the query to the resolved tenant", async () => {
    const calls: unknown[][] = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push([sql, params]);
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.loadChunkVectors(TENANT_ID);

    const selectCall = calls.find(([sql]) => /FROM chunks/i.test(sql as string));
    expect(selectCall?.[1]).toEqual([TENANT_ID]);
  });
});

describe("PgRaptorStore.loadSummaryVectors", () => {
  it("reads sensitivity/chunkIds from the summary row, falling back when metadata carries no sensitivity", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [
          {
            id: "summary-1",
            content: "a summary",
            embedding: "[0.4,0.5]",
            metadata: { sensitivity: "restricted" },
            chunk_ids: ["c1", "c2"],
          },
          {
            id: "summary-2",
            content: "another summary",
            embedding: "[0.6,0.7]",
            metadata: null,
            chunk_ids: ["c3"],
          },
        ] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const members = await store.loadSummaryVectors(TENANT_ID, 0);

    expect(members).toEqual([
      {
        id: "summary-1",
        content: "a summary",
        embedding: [0.4, 0.5],
        sensitivity: "restricted",
        chunkIds: ["c1", "c2"],
      },
      {
        id: "summary-2",
        content: "another summary",
        embedding: [0.6, 0.7],
        sensitivity: "confidential", // fallback — most restrictive, never a bypass
        chunkIds: ["c3"],
      },
    ]);
  });

  it("passes the requested level through to the query", async () => {
    const calls: unknown[][] = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push([sql, params]);
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.loadSummaryVectors(TENANT_ID, 2);

    const selectCall = calls.find(([sql]) => /FROM summaries/i.test(sql as string));
    expect(selectCall?.[1]).toEqual([TENANT_ID, 2]);
  });
});

describe("PgRaptorStore.saveSummary", () => {
  it("inserts the summaries row with sensitivity recorded in metadata, then the embeddings row", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (/INSERT INTO summaries/i.test(sql)) {
          return { rows: [{ id: "new-summary-id" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const summary: SummaryWrite = {
      level: 0,
      content: "a synthesized summary",
      source: null,
      chunkIds: ["c1", "c2"],
      sensitivity: "confidential",
      embedding: [0.1, 0.2],
      embeddingModel: "test-model",
    };

    const id = await store.saveSummary(TENANT_ID, summary);

    expect(id).toBe("new-summary-id");

    const summaryInsert = calls.find((c) => /INSERT INTO summaries/i.test(c.sql));
    expect(summaryInsert?.params).toEqual([
      TENANT_ID,
      0,
      "a synthesized summary",
      null,
      ["c1", "c2"],
      JSON.stringify({ sensitivity: "confidential" }),
    ]);

    const embeddingInsert = calls.find((c) => /INSERT INTO embeddings/i.test(c.sql));
    expect(embeddingInsert?.params).toEqual([TENANT_ID, "summary", "new-summary-id", "[0.1,0.2]", "test-model"]);
  });

  it("wraps the write in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (/INSERT INTO summaries/i.test(sql)) {
          return { rows: [{ id: "s1" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.saveSummary(TENANT_ID, {
      level: 0,
      content: "s",
      source: null,
      chunkIds: [],
      sensitivity: "public",
      embedding: [1],
      embeddingModel: "m",
    });

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of writing", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: false, reason: "not_found" }));

    await expect(
      store.saveSummary(TENANT_ID, {
        level: 0,
        content: "s",
        source: null,
        chunkIds: [],
        sensitivity: "public",
        embedding: [1],
        embeddingModel: "m",
      }),
    ).rejects.toThrow(/not_found/);
  });
});

describe("PgRaptorStore.clearSummaries", () => {
  it("deletes both the embeddings rows (source_type='summary') and the summaries rows, scoped to the tenant", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.clearSummaries(TENANT_ID);

    const embeddingsDelete = calls.find((c) => /DELETE FROM embeddings/i.test(c.sql));
    expect(embeddingsDelete?.sql).toMatch(/source_type = 'summary'/);
    expect(embeddingsDelete?.params).toEqual([TENANT_ID]);

    const summariesDelete = calls.find((c) => /DELETE FROM summaries/i.test(c.sql));
    expect(summariesDelete?.params).toEqual([TENANT_ID]);

    // embeddings cleared before summaries — order is not load-bearing for
    // correctness (no FK either direction), but this pins the intended
    // shape so a future edit that reorders them is a deliberate choice.
    const embeddingsIndex = calls.findIndex((c) => /DELETE FROM embeddings/i.test(c.sql));
    const summariesIndex = calls.findIndex((c) => /DELETE FROM summaries/i.test(c.sql));
    expect(embeddingsIndex).toBeLessThan(summariesIndex);
  });

  it("wraps both deletes in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.clearSummaries(TENANT_ID);

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of deleting", async () => {
    const client: PgPoolClient = { query: async () => ({ rows: [] as never[] }), release: () => {} };
    const pool: PgPool = { connect: async () => client };
    const store = new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: false, reason: "not_found" }));

    await expect(store.clearSummaries(TENANT_ID)).rejects.toThrow(/not_found/);
  });
});

describe("PgRaptorStore — container indexing policy exclusion (Phase 3)", () => {
  function recordingStore(rows: unknown[] = []) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: rows as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    return { calls, store: new PgRaptorStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null })) };
  }

  it("loadChunkVectors only reads chunks whose document is not policy-flagged", async () => {
    const { calls, store } = recordingStore();

    await store.loadChunkVectors(TENANT_ID);

    const select = calls.find((c) => /FROM chunks c/i.test(c.sql))!;
    expect(select.sql).toMatch(/JOIN documents d ON d\.id = c\.document_id/);
    expect(select.sql).toMatch(/d\.llm_enrichment = true/);
  });

  it("countPolicyExcludedChunks counts exactly the flagged complement", async () => {
    const { calls, store } = recordingStore([{ excluded: 3 }]);

    await expect(store.countPolicyExcludedChunks(TENANT_ID)).resolves.toBe(3);

    const count = calls.find((c) => /count\(\*\)/i.test(c.sql))!;
    expect(count.sql).toMatch(/d\.llm_enrichment = false/);
    expect(count.params).toEqual([TENANT_ID]);
  });
});
