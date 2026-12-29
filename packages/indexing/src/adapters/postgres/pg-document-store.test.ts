// Unit coverage for PgDocumentStore's SQL-composition/ordering logic
// (rule-testing rule 1 — "no exceptions for small functions with a branch or
// invariant"; mirrors packages/llm-usage/src/adapters/postgres/pg-usage-recorder.test.ts's
// fake-pool convention). A fake PgPool/PgPoolClient stands in for Postgres,
// recording every statement issued so the compute-then-persist ORDERING
// itself — the actual contract, per plan-phase-2.md's "Compute-then-persist
// ordering" — can be asserted directly (rule-testing rule 2's stated
// exception: assert on interaction order when the interaction itself is the
// contract). The real-DB proof (real upsert/cleanup/cascade behavior against
// real Postgres) lives in the one integration suite
// (postgres-adapters.integration.test.ts).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { DocumentWrite } from "../../domain/dtos.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgDocumentStore } from "./pg-document-store.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

let fakeFactContextIdCounter = 0;

function fakePool(opts: { existingChunkIds?: string[]; existingPropositionIds?: string[] } = {}) {
  const executedSql: string[] = [];
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let released = false;

  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      executedSql.push(sql);
      calls.push({ sql, params });

      if (/INSERT INTO documents/i.test(sql)) {
        return { rows: [{ id: "doc-1", row_version: "742" }] as never[] };
      }
      if (/SELECT id FROM chunks WHERE document_id/i.test(sql)) {
        return { rows: (opts.existingChunkIds ?? []).map((id) => ({ id })) as never[] };
      }
      if (/SELECT id FROM propositions WHERE chunk_id/i.test(sql)) {
        return { rows: (opts.existingPropositionIds ?? []).map((id) => ({ id })) as never[] };
      }
      // Every INSERT ... fact_context RETURNING id — chunk and proposition
      // inserts alike (insertFactContextRow reads rows[0].id either way).
      if (/INSERT INTO fact_context/i.test(sql)) {
        return { rows: [{ id: `fc-${fakeFactContextIdCounter++}` }] as never[] };
      }
      // No existing proposition content matches by default — supersession
      // resolution finds nothing (resolveSupersessionTarget's not-found
      // path), exercised explicitly by its own test below.
      if (/FROM fact_context fc\s+JOIN propositions p/i.test(sql)) {
        return { rows: [] as never[] };
      }
      return { rows: [] as never[] };
    },
    release: () => {
      released = true;
    },
  };
  const pool: PgPool = { connect: async () => client };
  return { pool, executedSql, calls, isReleased: () => released };
}

function baseChunkWrite(overrides: Partial<DocumentWrite["chunks"][number]> = {}): DocumentWrite["chunks"][number] {
  return {
    id: "chunk-1",
    content: "chunk content",
    chunkIndex: 0,
    tokenCount: 5,
    metadata: {},
    embedding: [0.1, 0.2],
    embeddingModel: "test-model",
    factContext: {
      scopes: ["global"],
      scopeSource: "inherited",
      assertedAt: "2026-01-01T00:00:00Z",
      trustTier: 2,
      sensitivity: "internal",
      epistemicStatus: "stated",
      components: [],
    },
    propositions: [],
    ...overrides,
  };
}

const BASE_DOC: DocumentWrite = {
  source: "confluence",
  sourceID: "page-1",
  sourceUrl: null,
  title: "Title",
  content: "content",
  metadata: { format: "markdown" },
  chunks: [baseChunkWrite()],
};

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

describe("PgDocumentStore.writeDocument", () => {
  it("runs the fixed compute-then-persist sequence: upsert -> capture stale ids -> cleanup -> insert new rows", async () => {
    const { pool, executedSql } = fakePool({ existingChunkIds: ["stale-chunk-1"] });
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const result = await store.writeDocument(TENANT_ID, BASE_DOC);

    expect(result).toEqual({ documentId: "doc-1", chunksIndexed: 1, rowVersion: "742" });

    const step = (pattern: RegExp) => executedSql.findIndex((sql) => pattern.test(sql));
    const upsertIdx = step(/INSERT INTO documents/i);
    const captureIdx = step(/SELECT id FROM chunks WHERE document_id/i);
    const deleteEmbeddingsIdx = step(/DELETE FROM embeddings/i);
    const deleteFactContextIdx = step(/DELETE FROM fact_context/i);
    const deleteChunksIdx = step(/DELETE FROM chunks WHERE document_id/i);
    const insertChunkIdx = step(/INSERT INTO chunks \(/i);
    const insertEmbeddingIdx = step(/INSERT INTO embeddings/i);
    const insertFactContextIdx = step(/INSERT INTO fact_context/i);

    expect(upsertIdx).toBeGreaterThanOrEqual(0);
    expect(captureIdx).toBeGreaterThan(upsertIdx);
    expect(deleteEmbeddingsIdx).toBeGreaterThan(captureIdx);
    expect(deleteFactContextIdx).toBeGreaterThan(deleteEmbeddingsIdx);
    expect(deleteChunksIdx).toBeGreaterThan(deleteFactContextIdx);
    expect(insertChunkIdx).toBeGreaterThan(deleteChunksIdx);
    expect(insertEmbeddingIdx).toBeGreaterThan(insertChunkIdx);
    expect(insertFactContextIdx).toBeGreaterThan(insertEmbeddingIdx);
  });

  it("wraps the whole sequence in BEGIN...COMMIT and releases the connection", async () => {
    const { pool, executedSql, isReleased } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, BASE_DOC);

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
    expect(isReleased()).toBe(true);
  });

  it("passes stale chunk ids captured before cleanup to the polymorphic deletes", async () => {
    const { pool, calls } = fakePool({ existingChunkIds: ["stale-a", "stale-b"] });
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, BASE_DOC);

    const embeddingsDelete = calls.find((c) => /DELETE FROM embeddings/i.test(c.sql));
    const factContextDelete = calls.find((c) => /DELETE FROM fact_context/i.test(c.sql));
    expect(embeddingsDelete?.params).toEqual([["stale-a", "stale-b"]]);
    expect(factContextDelete?.params).toEqual([["stale-a", "stale-b"]]);
  });

  it("refreshes title/source_url/metadata (not just content) on re-ingest, so a renamed source doc doesn't stay stale forever", async () => {
    const { pool, calls } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, {
      ...BASE_DOC,
      sourceUrl: "https://renamed.example/page-1",
      title: "Renamed Title",
      metadata: { format: "markdown", renamed: true },
    });

    const upsert = calls.find((c) => /INSERT INTO documents/i.test(c.sql));
    expect(upsert?.sql).toMatch(/DO UPDATE SET[\s\S]*source_url = EXCLUDED\.source_url/i);
    expect(upsert?.sql).toMatch(/title = EXCLUDED\.title/i);
    expect(upsert?.sql).toMatch(/metadata = EXCLUDED\.metadata/i);
    expect(upsert?.sql).toMatch(/content = EXCLUDED\.content/i);
    expect(upsert?.params).toEqual([
      TENANT_ID,
      "confluence",
      "page-1",
      "https://renamed.example/page-1",
      "Renamed Title",
      "content",
      JSON.stringify({ format: "markdown", renamed: true }),
      null,
      null,
      true,
      false,
      "org",
      null,
      null,
      null,
      null,
      null,
    ]);
    for (const col of ["visibility", "owner_subject"]) {
      expect(upsert?.sql).toMatch(new RegExp(`DO UPDATE SET[\\s\\S]*${col} = EXCLUDED\\.${col}`));
    }
    // The stamp is overwritten, except that an org rewrite with no stamp keeps the stored one (review F1).
    for (const col of ["shared_by", "shared_at"]) {
      expect(upsert?.sql).toMatch(new RegExp(`${col} = CASE WHEN EXCLUDED\\.visibility = 'org' AND documents\\.visibility = 'org' AND EXCLUDED\\.${col} IS NULL THEN documents\\.${col} ELSE EXCLUDED\\.${col} END`));
    }
  });

  it("binds the ingest fingerprint as the 8th upsert parameter, and NULL when the write carries none", async () => {
    const { pool, calls } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, { ...BASE_DOC, ingestFingerprint: "fp-1" });
    await store.writeDocument(TENANT_ID, BASE_DOC);

    const upserts = calls.filter((c) => /INSERT INTO documents/i.test(c.sql));
    expect(upserts[0]?.params).toHaveLength(17);
    expect(upserts[0]?.params?.[7]).toBe("fp-1");
    expect(upserts[1]?.params?.[7]).toBeNull();
    // Cleared on EVERY write, so a fingerprint-less rewrite never leaves a stale stamp.
    expect(upserts[0]?.sql).toMatch(/ingest_fingerprint = EXCLUDED\.ingest_fingerprint/i);
  });

  it("binds container_key and llm_enrichment (defaulting to NULL / true) and refreshes both on conflict", async () => {
    const { pool, calls } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, { ...BASE_DOC, containerKey: "chaptered", llmEnrichment: false });
    await store.writeDocument(TENANT_ID, BASE_DOC);

    const upserts = calls.filter((c) => /INSERT INTO documents/i.test(c.sql));
    expect(upserts[0]?.params?.slice(8, 10)).toEqual(["chaptered", false]);
    expect(upserts[1]?.params?.slice(8, 10)).toEqual([null, true]);
    // A key-less re-ingest keeps the stored key and is monotone toward off: stored AND incoming (never flips a stamp on).
    // ONE choke point normalises the key (review pass 2 #3), in the stored value and the policy guard alike.
    expect(upserts[0]?.sql).toContain("NULLIF(btrim($9::text), '')");
    expect(upserts[0]?.sql).not.toMatch(/p\.container_key = \$9/);
    expect(upserts[0]?.sql).toMatch(/container_key = COALESCE\(EXCLUDED\.container_key, documents\.container_key\)/i);
    expect(upserts[0]?.sql).toMatch(/llm_enrichment = CASE WHEN \$11::boolean THEN documents\.llm_enrichment WHEN EXCLUDED\.container_key IS NULL AND documents\.container_key IS NOT NULL THEN documents\.llm_enrichment AND EXCLUDED\.llm_enrichment ELSE EXCLUDED\.llm_enrichment END/i);
  });

  it("propagates a tenant-resolution failure instead of writing anything", async () => {
    const { pool, executedSql } = fakePool();
    const store = new PgDocumentStore(
      { default: pool },
      fakeTenantResolver({ ok: false, reason: "suspended" }),
    );

    await expect(store.writeDocument(TENANT_ID, BASE_DOC)).rejects.toThrow(/suspended/);
    expect(executedSql).toEqual([]);
  });
});

describe("PgDocumentStore.writeDocument — Layer 2 propositions", () => {
  function docWithOneProposition(
    propositionOverrides: Partial<DocumentWrite["chunks"][number]["propositions"][number]> = {},
  ): DocumentWrite {
    return {
      ...BASE_DOC,
      chunks: [
        baseChunkWrite({
          propositions: [
            {
              id: "prop-1",
              content: "An atomic fact.",
              embedding: [0.5, 0.6],
              embeddingModel: "test-model",
              factContext: {
                scopes: ["global"],
                scopeSource: "inherited",
                assertedAt: "2026-01-01T00:00:00Z",
                trustTier: 2,
                sensitivity: "internal",
                epistemicStatus: "stated",
                components: [],
              },
              ...propositionOverrides,
            },
          ],
        }),
      ],
    };
  }

  it("inserts a proposition's row, embedding, and fact_context AFTER its own chunk's row/embedding/fact_context", async () => {
    const { pool, calls } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, docWithOneProposition());

    const step = (pattern: RegExp) => calls.findIndex((c) => pattern.test(c.sql));
    const insertChunkIdx = step(/INSERT INTO chunks \(/i);
    const insertPropositionIdx = step(/INSERT INTO propositions/i);
    const insertEmbeddingIdxs = calls
      .map((c, i) => (/INSERT INTO embeddings/i.test(c.sql) ? i : -1))
      .filter((i) => i >= 0);
    const insertFactContextIdxs = calls
      .map((c, i) => (/INSERT INTO fact_context/i.test(c.sql) ? i : -1))
      .filter((i) => i >= 0);

    expect(insertPropositionIdx).toBeGreaterThan(insertChunkIdx);
    // Two embeddings (chunk + proposition) and two fact_context rows (chunk + proposition).
    expect(insertEmbeddingIdxs).toHaveLength(2);
    expect(insertFactContextIdxs).toHaveLength(2);
    expect(insertPropositionIdx).toBeLessThan(insertEmbeddingIdxs[1]!);
  });

  it("passes the proposition's own id/content/chunk_id/document_id to the propositions INSERT", async () => {
    const { pool, calls } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, docWithOneProposition());

    const propositionInsert = calls.find((c) => /INSERT INTO propositions/i.test(c.sql));
    expect(propositionInsert?.params).toEqual(["prop-1", TENANT_ID, "chunk-1", "doc-1", "An atomic fact."]);
  });

  it("does NOT query supersession candidates when the proposition has no supersedesRef", async () => {
    const { pool, calls } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, docWithOneProposition());

    expect(calls.some((c) => /FROM fact_context fc\s+JOIN propositions p/i.test(c.sql))).toBe(false);
    expect(calls.some((c) => /INSERT INTO fact_supersessions/i.test(c.sql))).toBe(false);
  });

  it("queries supersession candidates and, when one matches, writes fact_supersessions AFTER inserting the proposition's own fact_context", async () => {
    const executedSql: string[] = [];
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let factContextCounter = 0;
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        executedSql.push(sql);
        calls.push({ sql, params });
        if (/INSERT INTO documents/i.test(sql)) {
          return { rows: [{ id: "doc-1" }] as never[] };
        }
        if (/INSERT INTO fact_context/i.test(sql)) {
          return { rows: [{ id: `fc-${factContextCounter++}` }] as never[] };
        }
        if (/FROM fact_context fc\s+JOIN propositions p/i.test(sql)) {
          return { rows: [{ fact_context_id: "fc-target", content: "the December 2025 policy text" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.writeDocument(TENANT_ID, docWithOneProposition({ supersedesRef: "the December 2025 policy" }));

    const step = (pattern: RegExp) => calls.findIndex((c) => pattern.test(c.sql));
    const insertPropositionFactContextIdx = calls
      .map((c, i) => (/INSERT INTO fact_context/i.test(c.sql) ? i : -1))
      .filter((i) => i >= 0)[1]!; // second fact_context insert = the proposition's own
    const candidatesQueryIdx = step(/FROM fact_context fc\s+JOIN propositions p/i);
    const supersessionInsertIdx = step(/INSERT INTO fact_supersessions/i);

    expect(candidatesQueryIdx).toBeGreaterThan(insertPropositionFactContextIdx);
    expect(supersessionInsertIdx).toBeGreaterThan(candidatesQueryIdx);

    const supersessionInsert = calls.find((c) => /INSERT INTO fact_supersessions/i.test(c.sql));
    expect(supersessionInsert?.params).toEqual([TENANT_ID, "fc-1", "fc-target", "in_text"]);
  });

  it("skips writing fact_supersessions (never fails ingest) when supersedesRef matches no candidate", async () => {
    const { pool, calls } = fakePool(); // default: no candidates match
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(
      store.writeDocument(TENANT_ID, docWithOneProposition({ supersedesRef: "nothing matches this" })),
    ).resolves.toMatchObject({ chunksIndexed: 1 });

    expect(calls.some((c) => /INSERT INTO fact_supersessions/i.test(c.sql))).toBe(false);
  });
});

describe("PgDocumentStore.deleteDocument", () => {
  it("captures chunk ids first, deletes the polymorphic rows, then the documents row itself", async () => {
    const executedSql: string[] = [];
    const client: PgPoolClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (/SELECT c\.id/i.test(sql)) {
          return { rows: [{ id: "chunk-x" }] as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.deleteDocument(TENANT_ID, "confluence", "page-1");

    const step = (pattern: RegExp) => executedSql.findIndex((sql) => pattern.test(sql));
    const captureIdx = step(/SELECT c\.id/i);
    const deleteEmbeddingsIdx = step(/DELETE FROM embeddings/i);
    const deleteFactContextIdx = step(/DELETE FROM fact_context/i);
    const deleteDocumentIdx = step(/DELETE FROM documents/i);

    expect(captureIdx).toBeGreaterThanOrEqual(0);
    expect(deleteEmbeddingsIdx).toBeGreaterThan(captureIdx);
    expect(deleteFactContextIdx).toBeGreaterThan(deleteEmbeddingsIdx);
    expect(deleteDocumentIdx).toBeGreaterThan(deleteFactContextIdx);
  });

  it("is a no-op success (never throws) when no chunk ids are found for an absent document", async () => {
    const { pool } = fakePool({ existingChunkIds: [] });
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.deleteDocument(TENANT_ID, "confluence", "never-existed")).resolves.toBeUndefined();
  });
});

describe("PgDocumentStore.listDocumentRefs / getStoredDocument", () => {
  it("maps documents.source_id rows to DocumentRef[]", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [{ source_id: "a" }, { source_id: "b" }] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const refs = await store.listDocumentRefs(TENANT_ID, "confluence");

    expect(refs).toEqual([{ sourceID: "a" }, { sourceID: "b" }]);
  });

  it("returns null (not an error) when getStoredDocument finds no matching row", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const stored = await store.getStoredDocument(TENANT_ID, "confluence", "absent");

    expect(stored).toBeNull();
  });

  it("maps the stored row's snake_case columns to StoredDocument's camelCase shape", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [
          { content: "c", title: "t", source_url: "https://x", metadata: { format: "markdown" }, shared_by: "user:a", shared_at: "2026-12-27T10:00:00.000Z" },
        ] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const stored = await store.getStoredDocument(TENANT_ID, "confluence", "page-1");

    expect(stored).toEqual({
      content: "c",
      title: "t",
      sourceUrl: "https://x",
      metadata: { format: "markdown" },
      sharedBy: "user:a",
      sharedAt: "2026-12-27T10:00:00.000Z",
    });
  });
});

describe("PgDocumentStore.getSummariesByIds", () => {
  it("maps source_id/source_url rows to DocumentSourceSummary[]", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [
          { source_id: "page-1", source_url: "https://example.atlassian.net/wiki/page-1" },
          { source_id: "page-2", source_url: null },
        ] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const summaries = await store.getSummariesByIds(TENANT_ID, "confluence", ["page-1", "page-2"]);

    expect(summaries).toEqual([
      { sourceId: "page-1", sourceUrl: "https://example.atlassian.net/wiki/page-1" },
      { sourceId: "page-2", sourceUrl: null },
    ]);
  });

  it("returns an empty array without querying when no sourceIds are requested", async () => {
    let queried = false;
    const client: PgPoolClient = {
      query: async () => {
        queried = true;
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const summaries = await store.getSummariesByIds(TENANT_ID, "confluence", []);

    expect(summaries).toEqual([]);
    expect(queried).toBe(false);
  });

  it("passes tenantID, source, and the sourceIds array as the query params", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.getSummariesByIds(TENANT_ID, "confluence", ["page-1", "page-2"]);

    // withTenantScopedConnection wraps the actual SELECT in its own
    // BEGIN/SET LOCAL/COMMIT statements (tenant-scoped.ts) — find the one
    // call that is this method's own query, same convention as this file's
    // other describe blocks that don't assert on the full statement list.
    const selectCall = calls.find((call) => /SELECT source_id, source_url/.test(call.sql));
    expect(selectCall?.params).toEqual([TENANT_ID, "confluence", ["page-1", "page-2"]]);
    expect(selectCall?.sql).toMatch(/source_id = ANY\(\$3::text\[\]\)/);
  });
});

describe("PgDocumentStore.listCodeContainerFiles", () => {
  const REINDEX_DEFAULTS_METADATA_KEY = "__knowhowIndexingReindexDefaults";

  function rowFor(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: "doc-1",
      source_id: "acme/repo:main:src/index.ts",
      content: "export function add(a, b) { return a + b; }",
      updated_at: "2026-01-01T00:00:00.000Z",
      metadata: {
        repo: "acme/repo",
        branch: "main",
        path: "src/index.ts",
        language: "typescript",
        [REINDEX_DEFAULTS_METADATA_KEY]: {
          contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
          assertedAt: "2025-12-01T00:00:00.000Z",
        },
      },
      ...overrides,
    };
  }

  it("maps a code container row to CodeContainerFile, including contextDefaults/assertedAt parsed from the reserved metadata key", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [rowFor()] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const files = await store.listCodeContainerFiles(TENANT_ID, "acme/repo", "main");

    expect(files).toEqual([
      {
        sourceID: "acme/repo:main:src/index.ts",
        documentId: "doc-1",
        path: "src/index.ts",
        language: "typescript",
        content: "export function add(a, b) { return a + b; }",
        updatedAt: "2026-01-01T00:00:00.000Z",
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        assertedAt: "2025-12-01T00:00:00.000Z",
      },
    ]);
  });

  it("converts a Date updated_at column to an ISO string", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [rowFor({ updated_at: new Date("2026-02-02T00:00:00.000Z") })] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const [file] = await store.listCodeContainerFiles(TENANT_ID, "acme/repo", "main");

    expect(file?.updatedAt).toBe("2026-02-02T00:00:00.000Z");
  });

  it("defaults path/language to empty strings when absent from metadata, rather than throwing", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [rowFor({ metadata: { ...rowFor().metadata, path: undefined, language: undefined } })] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const [file] = await store.listCodeContainerFiles(TENANT_ID, "acme/repo", "main");

    expect(file?.path).toBe("");
    expect(file?.language).toBe("");
  });

  it("throws MissingCodeContainerFileMetadataError when the reserved reindex-defaults key is absent", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [rowFor({ metadata: { repo: "acme/repo", branch: "main", path: "x", language: "typescript" } })] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(store.listCodeContainerFiles(TENANT_ID, "acme/repo", "main")).rejects.toThrow(
      /missing required reindex fields/,
    );
  });

  it("passes tenantID, repo, and branch as the query params against a source='code' filter", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.listCodeContainerFiles(TENANT_ID, "acme/repo", "main");

    const selectCall = calls.find((call) => /FROM documents/.test(call.sql) && /metadata->>'repo'/.test(call.sql));
    expect(selectCall?.sql).toMatch(/source = 'code'/);
    expect(selectCall?.params).toEqual([TENANT_ID, "acme/repo", "main"]);
  });

  it("returns an empty array when no files match the container", async () => {
    const { pool } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const files = await store.listCodeContainerFiles(TENANT_ID, "acme/repo", "nonexistent-branch");

    expect(files).toEqual([]);
  });
});

describe("PgDocumentStore.getCodeLanguageDistribution", () => {
  it("maps grouped language/document_count rows to CodeLanguageDistributionEntry[], converting the numeric-string count", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [
          { language: "typescript", document_count: "12" },
          { language: "python", document_count: "3" },
        ] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const distribution = await store.getCodeLanguageDistribution(TENANT_ID);

    expect(distribution).toEqual([
      { language: "typescript", documentCount: 12 },
      { language: "python", documentCount: 3 },
    ]);
  });

  it("reports a null language (metadata missing the key) as 'unknown' rather than dropping the row", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [{ language: null, document_count: "1" }] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const distribution = await store.getCodeLanguageDistribution(TENANT_ID);

    expect(distribution).toEqual([{ language: "unknown", documentCount: 1 }]);
  });

  it("returns an empty array for a tenant with zero code documents, never an error", async () => {
    const { pool } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const distribution = await store.getCodeLanguageDistribution(TENANT_ID);

    expect(distribution).toEqual([]);
  });

  it("passes tenantID as the query param against a source='code' filter, grouped by language", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.getCodeLanguageDistribution(TENANT_ID);

    const selectCall = calls.find((call) => /FROM documents/.test(call.sql) && /GROUP BY/.test(call.sql));
    expect(selectCall?.sql).toMatch(/source = 'code'/);
    expect(selectCall?.sql).toMatch(/GROUP BY metadata->>'language'/);
    expect(selectCall?.params).toEqual([TENANT_ID]);
  });
});

describe("PgDocumentStore.listCodeContainerManifestFiles", () => {
  const REINDEX_DEFAULTS_METADATA_KEY = "__knowhowIndexingReindexDefaults";

  function manifestRowFor(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: "doc-1",
      source_id: "acme/repo:main:package.json",
      content: '{"name": "@acme/widgets"}',
      updated_at: "2026-01-01T00:00:00.000Z",
      metadata: {
        repo: "acme/repo",
        branch: "main",
        path: "package.json",
        language: "json",
        [REINDEX_DEFAULTS_METADATA_KEY]: {
          contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
          assertedAt: "2025-12-01T00:00:00.000Z",
        },
      },
      ...overrides,
    };
  }

  it("maps a matched manifest row to CodeContainerFile, same shape as listCodeContainerFiles", async () => {
    const client: PgPoolClient = {
      query: async () => ({ rows: [manifestRowFor()] as never[] }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const files = await store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", ["package.json"]);

    expect(files).toEqual([
      {
        sourceID: "acme/repo:main:package.json",
        documentId: "doc-1",
        path: "package.json",
        language: "json",
        content: '{"name": "@acme/widgets"}',
        updatedAt: "2026-01-01T00:00:00.000Z",
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        assertedAt: "2025-12-01T00:00:00.000Z",
      },
    ]);
  });

  it("throws MissingCodeContainerFileMetadataError when the reserved reindex-defaults key is absent, same guard as listCodeContainerFiles", async () => {
    const client: PgPoolClient = {
      query: async () => ({
        rows: [
          manifestRowFor({ metadata: { repo: "acme/repo", branch: "main", path: "package.json", language: "json" } }),
        ] as never[],
      }),
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await expect(
      store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", ["package.json"]),
    ).rejects.toThrow(/missing required reindex fields/);
  });

  it("returns an empty array without issuing a query when basenames is empty", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const files = await store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", []);

    expect(files).toEqual([]);
    expect(calls.filter((call) => /FROM documents/.test(call.sql))).toEqual([]);
  });

  it("returns an empty array when the container has no file matching any basename", async () => {
    const { pool } = fakePool();
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    const files = await store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", ["package.json"]);

    expect(files).toEqual([]);
  });

  it("passes tenantID, repo, branch, and basenames as query params, filtered to source='code' and basename = ANY(...)", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", ["package.json", "package-lock.json"]);

    const selectCall = calls.find((call) => /FROM documents/.test(call.sql) && /metadata->>'repo'/.test(call.sql));
    expect(selectCall?.sql).toMatch(/source = 'code'/);
    expect(selectCall?.sql).toMatch(/split_part\(metadata->>'path', '\/', -1\) = ANY\(\$4::text\[\]\)/);
    expect(selectCall?.params).toEqual([TENANT_ID, "acme/repo", "main", ["package.json", "package-lock.json"]]);
  });

  // CODE-REVIEW FIX (2026-09-28): the basename-only match has no path-depth constraint, so a
  // nested dependency manifest (e.g. `node_modules/lodash/package.json`,
  // `vendor/acme/composer.json`) would otherwise be indistinguishable from the container's own
  // manifest, producing a bogus tenant-wide CrossContainerCandidate. Asserts the query excludes
  // any path with a `node_modules/` or `vendor/` directory segment.
  //
  // CODE-REVIEW FIX (2026-09-28, second pass): widened to also assert the Python
  // vendored-dependency directory segments (`.venv/`, `venv/`, `.tox/`, `site-packages/`)
  // are excluded — MANIFEST_BASENAMES (tenant-candidate-index-builder.ts) includes
  // `pyproject.toml`/`setup.py`, so a checked-in/synced Python virtualenv's own
  // `site-packages/<pkg>/setup.py` was previously indistinguishable from this container's own
  // manifest, the exact same bug this fix's first pass closed for Node/PHP but left open for
  // Python.
  //
  // CODE-REVIEW FIX (2026-09-28, third pass): the second pass's exclusion list also included a
  // bare `env` alternative, dropped here — `env` is a plausible real path segment (e.g. a
  // container's own `packages/env/package.json`) with no special meaning, unlike `venv`/`.venv`
  // (Python's own `venv` stdlib module's fixed default names), so it was excluding real,
  // non-vendored manifests. See the paired regression test below.
  it("excludes nested node_modules/, vendor/, and Python vendored-dependency-directory manifest files from the SQL filter", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", ["package.json"]);

    const selectCall = calls.find((call) => /FROM documents/.test(call.sql) && /metadata->>'repo'/.test(call.sql));
    expect(selectCall?.sql).toMatch(/\(\^\|\/\)\(node_modules\|vendor\|\\\.venv\|venv\|\\\.tox\|site-packages\)\//);
  });

  // CODE-REVIEW FIX (2026-09-28, third pass) regression test: a genuine, non-vendored manifest
  // under a directory literally named `env/` must NOT be excluded — only `venv`/`.venv` (Python's
  // own actual virtualenv directory conventions) are vendored-directory signals; a bare `env`
  // segment is not.
  it("does NOT exclude a real manifest under a directory literally named env/ — only venv/.venv are vendored signals", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.listCodeContainerManifestFiles(TENANT_ID, "acme/repo", "main", ["package.json"]);

    const selectCall = calls.find((call) => /FROM documents/.test(call.sql) && /metadata->>'repo'/.test(call.sql));
    const exclusionSource = selectCall!.sql.match(/!~ '([^']+)'/)![1]!.replace(/\\\\/g, "\\");
    const exclusionPattern = new RegExp(exclusionSource);

    expect(exclusionPattern.test("packages/env/package.json")).toBe(false);
    expect(exclusionPattern.test("env/package.json")).toBe(false);
    // Still excluded — the actual Python virtualenv conventions.
    expect(exclusionPattern.test("venv/lib/site-packages/pkg/setup.py")).toBe(true);
    expect(exclusionPattern.test(".venv/lib/pkg/pyproject.toml")).toBe(true);
  });
});

describe("PgDocumentStore.getDedupState", () => {
  const INCOMING = {
    contentSha256: "ab".repeat(32),
    title: "Title",
    sourceUrl: null,
    metadata: { format: "markdown", n: 1 },
  };

  function dedupPool(row: Record<string, unknown> | null) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const client: PgPoolClient = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (/FROM documents d/i.test(sql)) {
          return { rows: (row === null ? [] : [row]) as never[] };
        }
        return { rows: [] as never[] };
      },
      release: () => {},
    };
    return { pool: { connect: async () => client } as PgPool, calls };
  }

  it("sets statement_timeout as a bound set_config parameter before the lookup, inside the tenant transaction", async () => {
    const { pool, calls } = dedupPool(null);
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.getDedupState(TENANT_ID, "confluence", "page-1", INCOMING, 1500);

    const timeoutIdx = calls.findIndex((c) => /set_config\('statement_timeout'/i.test(c.sql));
    const selectIdx = calls.findIndex((c) => /FROM documents d/i.test(c.sql));
    expect(calls[timeoutIdx]?.sql).toContain("$1");
    expect(calls[timeoutIdx]?.params).toEqual(["1500"]);
    expect(timeoutIdx).toBeGreaterThan(calls.findIndex((c) => /app\.tenant_id/i.test(c.sql)));
    expect(selectIdx).toBeGreaterThan(timeoutIdx);
  });

  it.each([0, -5, 1.5, 10_001, Number.NaN])("falls back to the 2000ms default for timeoutMs=%s", async (bad) => {
    const { pool, calls } = dedupPool(null);
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.getDedupState(TENANT_ID, "confluence", "page-1", INCOMING, bad);

    expect(calls.find((c) => /set_config\('statement_timeout'/i.test(c.sql))?.params).toEqual(["2000"]);
  });

  it("binds the incoming row fields, with metadata JSON-stringified exactly as writeDocument does", async () => {
    const { pool, calls } = dedupPool(null);
    const store = new PgDocumentStore({ default: pool }, fakeTenantResolver({ ok: true, dbTarget: null }));

    await store.getDedupState(TENANT_ID, "confluence", "page-1", INCOMING, 2000);

    expect(calls.find((c) => /FROM documents d/i.test(c.sql))?.params).toEqual([
      TENANT_ID,
      "confluence",
      "page-1",
      INCOMING.contentSha256,
      "Title",
      null,
      JSON.stringify(INCOMING.metadata),
      "org",
      null,
      null,
    ]);
  });

  it("returns null when no row exists and maps a row to plain DTO fields otherwise", async () => {
    const none = new PgDocumentStore({ default: dedupPool(null).pool }, fakeTenantResolver({ ok: true, dbTarget: null }));
    expect(await none.getDedupState(TENANT_ID, "confluence", "p", INCOMING, 2000)).toBeNull();

    const some = new PgDocumentStore(
      { default: dedupPool({ document_id: "doc-9", ingest_fingerprint: "fp", row_matches: true, chunk_count: "3" }).pool },
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );
    expect(await some.getDedupState(TENANT_ID, "confluence", "p", INCOMING, 2000)).toEqual({
      documentId: "doc-9",
      ingestFingerprint: "fp",
      rowMatches: true,
      chunkCount: 3,
    });
  });

  it("propagates an unusable-tenant throw (callers fail open, D3)", async () => {
    const store = new PgDocumentStore({ default: dedupPool(null).pool }, fakeTenantResolver({ ok: false, reason: "suspended" }));
    await expect(store.getDedupState(TENANT_ID, "confluence", "p", INCOMING, 2000)).rejects.toThrow(/suspended/);
  });
});
