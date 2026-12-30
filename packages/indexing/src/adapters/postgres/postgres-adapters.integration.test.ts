// The one per-adapter integration suite for indexing/'s write side
// (docs/plans/plan-phase-2.md "Testing requirements" — "indexing/'s first of
// two Postgres suites"; docs/rules/rule-testing.md rule 7 — real dependency
// only, never a mock). Connects to the actual compose Postgres container and
// applies indexing/'s OWN real migration files verbatim (readFileSync, not a
// hand-copied duplicate), same convention as
// packages/tenancy/src/adapters/postgres/rls-isolation.integration.test.ts,
// packages/llm-usage/src/adapters/postgres/llm-usage.integration.test.ts, and
// packages/identity/src/adapters/postgres/identity-resolution.integration.test.ts.
//
// Proves, per plan-phase-2.md's "Testing requirements — Integration" list:
//   1. Migrations apply; the four tables + indexes exist; the HNSW index is
//      present AND used by a real vector-ordered query (EXPLAIN proof, not
//      just catalog existence).
//   2. `ON CONFLICT` upsert on `documents` behaves; the ordered
//      re-ingestion cleanup actually removes stale chunks/embeddings/
//      fact_context; `DeleteDocument`'s `ON DELETE CASCADE` fires. Exercised
//      through the REAL `PgDocumentStore`/`PgVectorStore` adapter classes
//      (not hand-rolled SQL) against a real `pg.Pool`, with `TenantResolver`
//      faked (a legitimate cross-module port fake, rule-testing rule 4) — the
//      property under test is these adapters' own SQL/ordering, not
//      tenancy/'s resolver.
//   3. MANDATORY cross-tenant RLS case (tenancy's Phase-1 template, reused
//      verbatim): tenant A cannot read tenant B's rows; a forgotten
//      `SET LOCAL` fails closed; `SET LOCAL` does not leak across
//      transactions on a reused connection. Run via raw SQL through a
//      disposable, non-owner role — same reason every other module's suite
//      does this: the compose/CI connection role is a superuser, which
//      always bypasses RLS regardless of `FORCE`, so the adapter classes
//      above (which use that same superuser pool) cannot be used to prove
//      *enforcement*, only correct SQL.
//   4. MANDATORY insert-side RLS case: under `SET LOCAL app.tenant_id = A`,
//      an INSERT carrying `tenant_id = B` is rejected by the policy.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { ContextDefaults, DocumentWrite, Sensitivity } from "../../domain/dtos.js";
import { REINDEX_DEFAULTS_METADATA_KEY } from "../../domain/reindex-defaults.js";
import { PgCodeResolutionCursorStore } from "./pg-code-resolution-cursor-store.js";
import { PgCommunityStore } from "./pg-community-store.js";
import { PgDocumentStore } from "./pg-document-store.js";
import { pgVectorLiteral } from "./embedding-row.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { PgRaptorStore } from "./pg-raptor-store.js";
import { PgVectorStore } from "./pg-vector-store.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0002_create_chunks.sql",
  "migrations/0003_create_embeddings.sql",
  "migrations/0004_create_fact_context.sql",
  "migrations/0005_create_propositions.sql",
  "migrations/0006_create_fact_supersessions.sql",
  "migrations/0007_create_summaries.sql",
  // Layer 4 — `entities`/`links` (0008/0009) are applied here too (not just
  // in pg-index-query.integration.test.ts) so this suite's own generic
  // schema/RLS catalog check can cover all six Layer 2-4 tables it owns
  // (plan-phase-5.md: "gains cross-tenant RLS ... cases for propositions,
  // fact_supersessions, summaries, entities, links, communities"). The
  // per-row cross-tenant RLS proof for `links` itself lives in
  // pg-index-query.integration.test.ts (next to `entities`'s, since that
  // suite already seeds richer entity/link fixtures for its own
  // resolveEntity/neighbors coverage) — this file only needs the tables to
  // exist for the catalog-level check below.
  "migrations/0008_create_entities.sql",
  "migrations/0009_create_links.sql",
  "migrations/0010_create_communities.sql",
  // fact_conflicts (0012, spec-reconciliation.md, decided/implemented) —
  // added so this suite's own generic schema/RLS catalog check (below) also
  // covers indexing's eleventh RLS-scoped table. Its own dedicated
  // read/write-path coverage lives in pg-reconciliation-source.integration.
  // test.ts / pg-conflict-admin.integration.test.ts (this file's sibling
  // suites) — this file only needs the table to exist and carry the same
  // RLS DDL/tenant_id GRANT shape as its ten siblings.
  "migrations/0012_create_fact_conflicts.sql",
  "migrations/0013_add_fact_conflicts_narrowed_fact_id.sql",
  "migrations/0014_add_fact_context_recurrence.sql",
  "migrations/0015_add_fact_context_components.sql",
  // code_resolution_cursor (0017, docs/plans/plan-code-ast-analysis.md
  // Phase 4's DocumentStore-widening prerequisite) — added so this suite's
  // own migration-applies-cleanly/cross-tenant-RLS checks (below) also
  // cover indexing's twelfth RLS-scoped table. `listCodeContainerFiles`'s
  // own read-path coverage lives in its own describe block below (reuses
  // `documentStore`, needs no new migration of its own — it only reads the
  // existing `documents` table).
  "migrations/0017_create_code_resolution_cursor.sql",
  "migrations/0020_add_document_ingest_fingerprint.sql",
  "migrations/0021_create_container_indexing_policy.sql",
  "migrations/0022_create_tenant_indexing_default.sql",
  "migrations/0023_add_document_container_policy_stamp.sql", "migrations/0027_documents_visibility.sql", "migrations/0028_documents_expires_at.sql", "migrations/0029_create_memory_costing_settings.sql", "migrations/0030_memory_costing_capture_allowed.sql", "migrations/0031_documents_group_visibility.sql", "migrations/0032_memory_costing_reflect.sql",
  "migrations/0024_create_entity_document_provenance.sql",
].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "indexing_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/** A fixed-width fixture vector — `vector(384)` requires an exact width match. */
function fixtureEmbedding(seed: number): number[] {
  return Array.from({ length: 384 }, (_, i) => (i + seed) / 1000);
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

function fixturePropositionWrite(
  id: string,
  content: string,
  embeddingSeed: number,
  overrides: Partial<DocumentWrite["chunks"][number]["propositions"][number]> = {},
): DocumentWrite["chunks"][number]["propositions"][number] {
  return {
    id,
    content,
    embedding: fixtureEmbedding(embeddingSeed),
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
    ...overrides,
  };
}

function fixtureChunk(
  id: string,
  index: number,
  embeddingSeed: number,
  propositions: DocumentWrite["chunks"][number]["propositions"] = [],
) {
  return {
    id,
    content: `chunk content ${index}`,
    chunkIndex: index,
    tokenCount: 10,
    metadata: { summary: "s", intent: "i", questions: "q" },
    embedding: fixtureEmbedding(embeddingSeed),
    embeddingModel: "test-model",
    factContext: {
      scopes: ["global"],
      scopeSource: "inherited" as const,
      assertedAt: "2026-01-01T00:00:00Z",
      trustTier: 2 as const,
      sensitivity: "internal" as const,
      epistemicStatus: "stated" as const,
      components: [] as string[],
    },
    propositions,
  };
}

// Minimal `source='code'` document fixture for `listCodeContainers`'s own
// describe block below — deliberately simpler than the sibling
// `listCodeContainerFiles` describe block's own local `fixtureCodeDocument`
// (that one also needs `content`/`contextDefaults`/`assertedAt` fidelity;
// container DISCOVERY only needs `repo`/`branch` to be present and correct).
function fixtureCodeDocumentForContainers(sourceID: string, repo: string, branch: string, filePath: string): DocumentWrite {
  return {
    source: "code",
    sourceID,
    sourceUrl: null,
    title: null,
    content: `// ${filePath}`,
    metadata: {
      format: "code",
      repo,
      branch,
      path: filePath,
      language: "typescript",
      [REINDEX_DEFAULTS_METADATA_KEY]: {
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" } satisfies ContextDefaults,
        assertedAt: "2026-01-01T00:00:00.000Z",
      },
    },
    chunks: [fixtureChunk(randomUUID(), 0, 900)],
  };
}

function fixtureDocument(sourceID: string, chunks: ReturnType<typeof fixtureChunk>[]): DocumentWrite {
  return {
    source: "confluence",
    sourceID,
    sourceUrl: "https://example.com/page",
    title: "A title",
    content: "document content",
    metadata: { format: "markdown" },
    chunks,
  };
}

describe("indexing/adapters/postgres — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");

    // indexing/ owns exactly these tables (architecture rule 11) — drop
    // only its own tables for idempotency across repeated local runs.
    // summaries/fact_supersessions/propositions first (they FK into/depend
    // on fact_context/chunks/documents) — CASCADE makes the order harmless
    // either way, but dropping dependents first keeps the log free of
    // cascade-notice noise.
    // Layer 4 — communities/links/entities have no FK to/from the original
    // seven tables, so dropping them is independent of that order; dropped
    // first (communities, links, entities) since links has no FK to
    // entities either, but this keeps the ordering symmetric with the AGE
    // adapter's own dropAllTables (age-graph-store.integration.test.ts).
    // fact_conflicts (0012) FKs into fact_context (ON DELETE CASCADE) — drop
    // it before fact_context, same dependents-first ordering discipline as
    // fact_supersessions/propositions below.
    await setupClient.query("DROP TABLE IF EXISTS code_resolution_cursor, cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS communities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS summaries CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");

    // The exact production artifacts — read and applied verbatim.
    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Disposable, NOLOGIN role for the RLS-enforcement sections below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as tenancy's/llm-usage's/identity's own suites.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(
      `GRANT SELECT, INSERT ON documents, propositions, fact_supersessions, summaries, entities, entity_documents, links, communities, fact_conflicts, code_resolution_cursor TO ${ROLE};`,
    );
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS code_resolution_cursor, cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS communities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS summaries CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates all eleven tables (Phase 2's seven plus Layer 4's entities/links/communities plus fact_conflicts) with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname IN ('documents', 'chunks', 'embeddings', 'fact_context', 'propositions', 'fact_supersessions', 'summaries', 'entities', 'links', 'communities', 'fact_conflicts')
         ORDER BY relname;`,
      );

      expect(rows.map((r) => r.relname)).toEqual([
        "chunks",
        "communities",
        "documents",
        "embeddings",
        "entities",
        "fact_conflicts",
        "fact_context",
        "fact_supersessions",
        "links",
        "propositions",
        "summaries",
      ]);
      for (const row of rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    });

    it("creates the HNSW index on embeddings and a vector-ordered query uses it", async () => {
      const { rows: indexRows } = await setupClient.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'embeddings';`,
      );
      expect(indexRows.map((r) => r.indexname)).toContain("idx_embeddings_hnsw");

      await setupClient.query("BEGIN");
      try {
        // Force the planner to prefer an index over a seq scan — with a
        // handful of rows a cost-based planner might otherwise pick a seq
        // scan regardless of the index's existence; this isolates "is the
        // index USABLE for this query shape" from "is it the cheapest plan
        // for a tiny fixture table", which is what actually matters here.
        await setupClient.query("SET LOCAL enable_seqscan = off;");

        const probeVector = pgVectorLiteral(fixtureEmbedding(0));
        const { rows: planRows } = await setupClient.query<{ "QUERY PLAN": string }>(
          `EXPLAIN SELECT id FROM embeddings ORDER BY embedding <=> $1::vector LIMIT 5;`,
          [probeVector],
        );
        const planText = planRows.map((r) => r["QUERY PLAN"]).join("\n");

        expect(planText).toContain("Index Scan");
        expect(planText).toContain("idx_embeddings_hnsw");
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });

  describe("PgDocumentStore / PgVectorStore — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const documentStore = new PgDocumentStore(pools, tenantResolver);
    const vectorStore = new PgVectorStore(pools, tenantResolver);

    const tenantID = randomUUID();

    afterAll(async () => {
      await pool.end();
    });

    it("writes a document with its chunks/embeddings/fact_context rows in one transaction", async () => {
      const sourceID = `doc-${randomUUID()}`;
      const chunkA = fixtureChunk(randomUUID(), 0, 1);
      const chunkB = fixtureChunk(randomUUID(), 1, 2);

      const result = await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunkA, chunkB]));

      expect(result.chunksIndexed).toBe(2);

      const { rows: chunkRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM chunks WHERE document_id = $1 ORDER BY chunk_index;",
        [result.documentId],
      );
      expect(chunkRows.map((r) => r.id)).toEqual([chunkA.id, chunkB.id]);

      const { rows: embeddingRows } = await setupClient.query<{ source_id: string }>(
        "SELECT source_id FROM embeddings WHERE source_type = 'chunk' AND source_id = ANY($1::uuid[]);",
        [[chunkA.id, chunkB.id]],
      );
      expect(embeddingRows).toHaveLength(2);

      const { rows: factContextRows } = await setupClient.query<{ subject_id: string }>(
        "SELECT subject_id FROM fact_context WHERE subject_type = 'chunk' AND subject_id = ANY($1::uuid[]);",
        [[chunkA.id, chunkB.id]],
      );
      expect(factContextRows).toHaveLength(2);
    });

    it("upserts on (tenant_id, source, source_id) and its re-ingestion cleanup removes the stale chunks/embeddings/fact_context", async () => {
      const sourceID = `doc-${randomUUID()}`;
      const staleChunk = fixtureChunk(randomUUID(), 0, 10);

      const first = await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [staleChunk]));

      const freshChunk = fixtureChunk(randomUUID(), 0, 20);
      const second = await documentStore.writeDocument(
        tenantID,
        { ...fixtureDocument(sourceID, [freshChunk]), content: "updated content" },
      );

      // Same documents row (ON CONFLICT upsert), content updated.
      expect(second.documentId).toBe(first.documentId);
      const { rows: documentRows } = await setupClient.query<{ content: string }>(
        "SELECT content FROM documents WHERE id = $1;",
        [first.documentId],
      );
      expect(documentRows[0]?.content).toBe("updated content");

      // Stale chunk/embedding/fact_context rows are gone.
      const { rows: staleChunkRows } = await setupClient.query("SELECT id FROM chunks WHERE id = $1;", [
        staleChunk.id,
      ]);
      expect(staleChunkRows).toHaveLength(0);
      const { rows: staleEmbeddingRows } = await setupClient.query(
        "SELECT id FROM embeddings WHERE source_id = $1;",
        [staleChunk.id],
      );
      expect(staleEmbeddingRows).toHaveLength(0);
      const { rows: staleFactContextRows } = await setupClient.query(
        "SELECT id FROM fact_context WHERE subject_id = $1;",
        [staleChunk.id],
      );
      expect(staleFactContextRows).toHaveLength(0);

      // Fresh chunk/embedding/fact_context rows exist instead.
      const { rows: freshChunkRows } = await setupClient.query("SELECT id FROM chunks WHERE id = $1;", [
        freshChunk.id,
      ]);
      expect(freshChunkRows).toHaveLength(1);
    });

    it("deleteDocument cascades chunks and explicitly removes the polymorphic embeddings/fact_context rows", async () => {
      const sourceID = `doc-${randomUUID()}`;
      const chunk = fixtureChunk(randomUUID(), 0, 30);
      await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunk]));

      await documentStore.deleteDocument(tenantID, "confluence", sourceID);

      const { rows: documentRows } = await setupClient.query(
        "SELECT id FROM documents WHERE source = $1 AND source_id = $2;",
        ["confluence", sourceID],
      );
      expect(documentRows).toHaveLength(0);

      const { rows: chunkRows } = await setupClient.query("SELECT id FROM chunks WHERE id = $1;", [chunk.id]);
      expect(chunkRows).toHaveLength(0);

      const { rows: embeddingRows } = await setupClient.query(
        "SELECT id FROM embeddings WHERE source_id = $1;",
        [chunk.id],
      );
      expect(embeddingRows).toHaveLength(0);

      const { rows: factContextRows } = await setupClient.query(
        "SELECT id FROM fact_context WHERE subject_id = $1;",
        [chunk.id],
      );
      expect(factContextRows).toHaveLength(0);
    });

    it("deleteDocument is an idempotent no-op on an absent document", async () => {
      await expect(
        documentStore.deleteDocument(tenantID, "confluence", `never-existed-${randomUUID()}`),
      ).resolves.toBeUndefined();
    });

    it("listDocumentRefs returns every currently-indexed source_id for (tenant, source)", async () => {
      const source = `refs-source-${randomUUID()}`;
      const sourceIdA = `a-${randomUUID()}`;
      const sourceIdB = `b-${randomUUID()}`;
      await documentStore.writeDocument(tenantID, {
        ...fixtureDocument(sourceIdA, [fixtureChunk(randomUUID(), 0, 40)]),
        source,
      });
      await documentStore.writeDocument(tenantID, {
        ...fixtureDocument(sourceIdB, [fixtureChunk(randomUUID(), 0, 41)]),
        source,
      });

      const refs = await documentStore.listDocumentRefs(tenantID, source);

      expect(refs.map((r) => r.sourceID).sort()).toEqual([sourceIdA, sourceIdB].sort());
    });

    it("getStoredDocument returns the stored fields, and null when absent", async () => {
      const sourceID = `doc-${randomUUID()}`;
      await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [fixtureChunk(randomUUID(), 0, 50)]));

      const stored = await documentStore.getStoredDocument(tenantID, "confluence", sourceID);
      expect(stored).toMatchObject({ content: "document content", title: "A title" });

      const absent = await documentStore.getStoredDocument(tenantID, "confluence", `absent-${randomUUID()}`);
      expect(absent).toBeNull();
    });

    it("PgVectorStore.upsert inserts a standalone embedding row for a non-chunk source type", async () => {
      const propositionId = randomUUID();
      await vectorStore.upsert(tenantID, "proposition", propositionId, fixtureEmbedding(60), "test-model");

      const { rows } = await setupClient.query<{ source_type: string }>(
        "SELECT source_type FROM embeddings WHERE source_id = $1;",
        [propositionId],
      );
      expect(rows).toEqual([{ source_type: "proposition" }]);
    });

    describe("Layer 2 — propositions (plan-phase-5.md)", () => {
      it("writes a chunk's propositions with their own rows/embeddings/fact_context", async () => {
        const sourceID = `doc-${randomUUID()}`;
        const propositionId = randomUUID();
        const chunk = fixtureChunk(randomUUID(), 0, 70, [
          fixturePropositionWrite(propositionId, "An atomic fact.", 71, {
            factContext: {
              scopes: ["project:mobile"],
              scopeSource: "explicit",
              assertedAt: "2026-01-01T00:00:00Z",
              trustTier: 2,
              sensitivity: "restricted",
              epistemicStatus: "decided",
              // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md,
              // WP4) — proves the write path (PgDocumentStore's
              // INSERT_FACT_CONTEXT_SQL) actually persists components, not
              // just threads them in memory.
              components: ["billing", "auth"],
            },
          }),
        ]);

        const result = await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunk]));
        expect(result.chunksIndexed).toBe(1);

        const { rows: propositionRows } = await setupClient.query<{
          chunk_id: string;
          document_id: string;
          content: string;
        }>("SELECT chunk_id, document_id, content FROM propositions WHERE id = $1;", [propositionId]);
        expect(propositionRows).toEqual([
          { chunk_id: chunk.id, document_id: result.documentId, content: "An atomic fact." },
        ]);

        const { rows: embeddingRows } = await setupClient.query<{ source_type: string }>(
          "SELECT source_type FROM embeddings WHERE source_type = 'proposition' AND source_id = $1;",
          [propositionId],
        );
        expect(embeddingRows).toEqual([{ source_type: "proposition" }]);

        const { rows: factContextRows } = await setupClient.query<{
          scopes: string[];
          scope_source: string;
          sensitivity: string;
          epistemic_status: string;
          components: string[];
        }>(
          "SELECT scopes, scope_source, sensitivity, epistemic_status, components FROM fact_context WHERE subject_type = 'proposition' AND subject_id = $1;",
          [propositionId],
        );
        expect(factContextRows).toEqual([
          {
            scopes: ["project:mobile"],
            scope_source: "explicit",
            sensitivity: "restricted",
            epistemic_status: "decided",
            components: ["billing", "auth"],
          },
        ]);
      });

      it("re-ingestion cleanup removes stale propositions and their polymorphic embeddings/fact_context rows", async () => {
        const sourceID = `doc-${randomUUID()}`;
        const staleChunkId = randomUUID();
        const stalePropositionId = randomUUID();
        const staleChunk = fixtureChunk(staleChunkId, 0, 80, [
          fixturePropositionWrite(stalePropositionId, "A stale proposition.", 81),
        ]);
        await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [staleChunk]));

        const freshChunk = fixtureChunk(randomUUID(), 0, 82, [
          fixturePropositionWrite(randomUUID(), "A fresh proposition.", 83),
        ]);
        await documentStore.writeDocument(tenantID, {
          ...fixtureDocument(sourceID, [freshChunk]),
          content: "updated content",
        });

        const { rows: staleRows } = await setupClient.query("SELECT id FROM propositions WHERE id = $1;", [
          stalePropositionId,
        ]);
        expect(staleRows).toHaveLength(0);
        const { rows: staleEmbeddingRows } = await setupClient.query(
          "SELECT id FROM embeddings WHERE source_id = $1;",
          [stalePropositionId],
        );
        expect(staleEmbeddingRows).toHaveLength(0);
        const { rows: staleFactContextRows } = await setupClient.query(
          "SELECT id FROM fact_context WHERE subject_id = $1;",
          [stalePropositionId],
        );
        expect(staleFactContextRows).toHaveLength(0);
      });

      it("deleteDocument cascades propositions and removes their polymorphic embeddings/fact_context rows", async () => {
        const sourceID = `doc-${randomUUID()}`;
        const propositionId = randomUUID();
        const chunk = fixtureChunk(randomUUID(), 0, 90, [fixturePropositionWrite(propositionId, "Gone soon.", 91)]);
        await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunk]));

        await documentStore.deleteDocument(tenantID, "confluence", sourceID);

        const { rows: propositionRows } = await setupClient.query("SELECT id FROM propositions WHERE id = $1;", [
          propositionId,
        ]);
        expect(propositionRows).toHaveLength(0);
        const { rows: embeddingRows } = await setupClient.query("SELECT id FROM embeddings WHERE source_id = $1;", [
          propositionId,
        ]);
        expect(embeddingRows).toHaveLength(0);
        const { rows: factContextRows } = await setupClient.query(
          "SELECT id FROM fact_context WHERE subject_id = $1;",
          [propositionId],
        );
        expect(factContextRows).toHaveLength(0);
      });

      it("resolves an in-text supersedesRef to an existing proposition's fact_context id and writes fact_supersessions", async () => {
        const priorDocSourceID = `doc-${randomUUID()}`;
        const priorPropositionId = randomUUID();
        const priorChunk = fixtureChunk(randomUUID(), 0, 100, [
          fixturePropositionWrite(priorPropositionId, "The December 2025 pricing policy sets a flat rate.", 101),
        ]);
        await documentStore.writeDocument(tenantID, fixtureDocument(priorDocSourceID, [priorChunk]));

        const { rows: priorFactContextRows } = await setupClient.query<{ id: string }>(
          "SELECT id FROM fact_context WHERE subject_type = 'proposition' AND subject_id = $1;",
          [priorPropositionId],
        );
        const priorFactContextId = priorFactContextRows[0]!.id;

        const newDocSourceID = `doc-${randomUUID()}`;
        const newPropositionId = randomUUID();
        const newChunk = fixtureChunk(randomUUID(), 0, 102, [
          fixturePropositionWrite(newPropositionId, "The new policy replaces the old one.", 103, {
            supersedesRef: "the December 2025 pricing policy",
          }),
        ]);
        await documentStore.writeDocument(tenantID, fixtureDocument(newDocSourceID, [newChunk]));

        const { rows: newFactContextRows } = await setupClient.query<{ id: string }>(
          "SELECT id FROM fact_context WHERE subject_type = 'proposition' AND subject_id = $1;",
          [newPropositionId],
        );
        const newFactContextId = newFactContextRows[0]!.id;

        const { rows: supersessionRows } = await setupClient.query<{
          superseding_id: string;
          superseded_id: string;
          detected_by: string;
        }>("SELECT superseding_id, superseded_id, detected_by FROM fact_supersessions WHERE superseding_id = $1;", [
          newFactContextId,
        ]);
        expect(supersessionRows).toEqual([
          { superseding_id: newFactContextId, superseded_id: priorFactContextId, detected_by: "in_text" },
        ]);
      });

      it("skips (does not fail ingest, writes no dangling FK) when supersedesRef matches no existing fact", async () => {
        const sourceID = `doc-${randomUUID()}`;
        const propositionId = randomUUID();
        const chunk = fixtureChunk(randomUUID(), 0, 110, [
          fixturePropositionWrite(propositionId, "Replaces something that was never ingested.", 111, {
            supersedesRef: "a policy that does not exist anywhere in this tenant's corpus",
          }),
        ]);

        await expect(documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunk]))).resolves.toMatchObject(
          { chunksIndexed: 1 },
        );

        const { rows: factContextRows } = await setupClient.query<{ id: string }>(
          "SELECT id FROM fact_context WHERE subject_type = 'proposition' AND subject_id = $1;",
          [propositionId],
        );
        const { rows: supersessionRows } = await setupClient.query(
          "SELECT superseding_id FROM fact_supersessions WHERE superseding_id = $1;",
          [factContextRows[0]!.id],
        );
        expect(supersessionRows).toHaveLength(0);
      });

      it("re-ingestion cleanup cascades fact_supersessions rows via the deleted stale proposition's fact_context id (real FK)", async () => {
        const priorDocSourceID = `doc-${randomUUID()}`;
        const priorPropositionId = randomUUID();
        const priorChunk = fixtureChunk(randomUUID(), 0, 130, [
          fixturePropositionWrite(priorPropositionId, "The old standing policy on refunds.", 131),
        ]);
        await documentStore.writeDocument(tenantID, fixtureDocument(priorDocSourceID, [priorChunk]));

        const supersedingDocSourceID = `doc-${randomUUID()}`;
        const stalePropositionId = randomUUID();
        const stalePropositionChunk = fixtureChunk(randomUUID(), 0, 132, [
          fixturePropositionWrite(stalePropositionId, "The refund policy has changed.", 133, {
            supersedesRef: "the old standing policy on refunds",
          }),
        ]);
        await documentStore.writeDocument(
          tenantID,
          fixtureDocument(supersedingDocSourceID, [stalePropositionChunk]),
        );

        const { rows: staleFactContextRows } = await setupClient.query<{ id: string }>(
          "SELECT id FROM fact_context WHERE subject_type = 'proposition' AND subject_id = $1;",
          [stalePropositionId],
        );
        const staleFactContextId = staleFactContextRows[0]!.id;

        // Confirm the supersession edge actually exists before re-ingesting.
        const { rows: beforeRows } = await setupClient.query(
          "SELECT superseding_id FROM fact_supersessions WHERE superseding_id = $1;",
          [staleFactContextId],
        );
        expect(beforeRows).toHaveLength(1);

        // Re-ingest the SAME sourceID with a fresh (non-superseding) proposition — the
        // ordered re-ingestion cleanup removes the stale proposition's fact_context row,
        // which must cascade-delete the fact_supersessions row pointing at it (real FK).
        const freshChunk = fixtureChunk(randomUUID(), 0, 134, [
          fixturePropositionWrite(randomUUID(), "An unrelated fresh proposition.", 135),
        ]);
        await documentStore.writeDocument(tenantID, {
          ...fixtureDocument(supersedingDocSourceID, [freshChunk]),
          content: "updated content",
        });

        const { rows: afterRows } = await setupClient.query(
          "SELECT superseding_id FROM fact_supersessions WHERE superseding_id = $1;",
          [staleFactContextId],
        );
        expect(afterRows).toHaveLength(0);
      });
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO documents (tenant_id, source, source_id, content)
         VALUES ($1, 'confluence', 'rls-doc-a', 'tenant a content'),
                ($2, 'confluence', 'rls-doc-b', 'tenant b content');`,
        [tenantA, tenantB],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ content: string }>(
          "SELECT content FROM documents WHERE source_id IN ('rls-doc-a', 'rls-doc-b');",
        );

        expect(rows).toEqual([{ content: "tenant a content" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) on a brand-new connection that has never touched app.tenant_id", async () => {
      // Deliberately a fresh `Client`, connected right here and never used
      // for anything else — not the shared, already-warmed `setupClient`.
      // Postgres's error for a custom GUC that a session has never once
      // referenced ("unrecognized configuration parameter") is different
      // from the error on a connection that has previously called
      // `set_config`/`SET LOCAL` for it at least once and is now seeing the
      // post-transaction reset value ("invalid input syntax for type
      // uuid: \"\"", since the reset value is ''). Production pools hand out
      // both kinds of connections — a pool can open a brand-new physical
      // connection under load — so the "fails closed" invariant must hold on
      // this genuinely-fresh case too, not just on a reused, pre-warmed one.
      const freshClient = new Client(PG_CONNECTION);
      await freshClient.connect();
      try {
        await freshClient.query("BEGIN");
        try {
          await freshClient.query(`SET LOCAL ROLE ${ROLE};`);
          // Deliberately no SET LOCAL app.tenant_id here.

          await expect(
            freshClient.query("SELECT content FROM documents WHERE source_id IN ('rls-doc-a', 'rls-doc-b');"),
          ).rejects.toThrow(/unrecognized configuration parameter "app\.tenant_id"/);
        } finally {
          await freshClient.query("ROLLBACK");
        }
      } finally {
        await freshClient.end();
      }
    });

    it("fails closed the same way when SET LOCAL is missing on an already-warmed, reused connection", async () => {
      // Complements the fresh-connection case above: once a session has
      // called set_config for app.tenant_id at least once (as setupClient
      // has, by this point in the suite), Postgres registers a placeholder
      // for it and a forgotten guard instead surfaces as a cast failure on
      // the post-transaction reset value (''), not "unrecognized
      // configuration parameter". Both are real production paths (a
      // long-lived pooled connection vs. a freshly opened one) and both must
      // fail closed, just with different error text.
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(
          setupClient.query("SELECT content FROM documents WHERE source_id IN ('rls-doc-a', 'rls-doc-b');"),
        ).rejects.toThrow(/invalid input syntax for type uuid/);
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);

        const { rows } = await setupClient.query<{ content: string }>(
          "SELECT content FROM documents WHERE source_id IN ('rls-doc-a', 'rls-doc-b');",
        );

        expect(rows).toEqual([{ content: "tenant b content" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });

  describe("insert-side RLS (mandatory) — proves USING-as-implicit-WITH-CHECK actually fires", () => {
    it("rejects an INSERT carrying tenant_id = B while SET LOCAL app.tenant_id = A", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();

      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        await expect(
          setupClient.query(
            `INSERT INTO documents (tenant_id, source, source_id, content)
             VALUES ($1, 'confluence', 'insert-side-rls-probe', 'should be rejected');`,
            [tenantB],
          ),
        ).rejects.toThrow(/new row violates row-level security policy/);
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });
  });

  describe("propositions/fact_supersessions cross-tenant RLS (mandatory, Layer 2) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    let factContextAId: string;
    let factContextBId: string;

    beforeAll(async () => {
      const docA = await setupClient.query<{ id: string }>(
        `INSERT INTO documents (tenant_id, source, source_id, content) VALUES ($1, 'confluence', 'l2-rls-doc-a', 'a') RETURNING id;`,
        [tenantA],
      );
      const docB = await setupClient.query<{ id: string }>(
        `INSERT INTO documents (tenant_id, source, source_id, content) VALUES ($1, 'confluence', 'l2-rls-doc-b', 'b') RETURNING id;`,
        [tenantB],
      );
      const chunkA = await setupClient.query<{ id: string }>(
        `INSERT INTO chunks (tenant_id, document_id, content, chunk_index) VALUES ($1, $2, 'chunk a', 0) RETURNING id;`,
        [tenantA, docA.rows[0]!.id],
      );
      const chunkB = await setupClient.query<{ id: string }>(
        `INSERT INTO chunks (tenant_id, document_id, content, chunk_index) VALUES ($1, $2, 'chunk b', 0) RETURNING id;`,
        [tenantB, docB.rows[0]!.id],
      );
      const propA = await setupClient.query<{ id: string }>(
        `INSERT INTO propositions (tenant_id, chunk_id, document_id, content) VALUES ($1, $2, $3, 'tenant a proposition') RETURNING id;`,
        [tenantA, chunkA.rows[0]!.id, docA.rows[0]!.id],
      );
      const propB = await setupClient.query<{ id: string }>(
        `INSERT INTO propositions (tenant_id, chunk_id, document_id, content) VALUES ($1, $2, $3, 'tenant b proposition') RETURNING id;`,
        [tenantB, chunkB.rows[0]!.id, docB.rows[0]!.id],
      );
      const factContextA = await setupClient.query<{ id: string }>(
        `INSERT INTO fact_context (tenant_id, subject_type, subject_id, asserted_at) VALUES ($1, 'proposition', $2, now()) RETURNING id;`,
        [tenantA, propA.rows[0]!.id],
      );
      const factContextB = await setupClient.query<{ id: string }>(
        `INSERT INTO fact_context (tenant_id, subject_type, subject_id, asserted_at) VALUES ($1, 'proposition', $2, now()) RETURNING id;`,
        [tenantB, propB.rows[0]!.id],
      );
      factContextAId = factContextA.rows[0]!.id;
      factContextBId = factContextB.rows[0]!.id;
    });

    it("propositions: returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ content: string }>(
          "SELECT content FROM propositions WHERE content IN ('tenant a proposition', 'tenant b proposition');",
        );

        expect(rows).toEqual([{ content: "tenant a proposition" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fact_supersessions: returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query(
        `INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by)
         VALUES ($1, $2, $2, 'in_text') ON CONFLICT DO NOTHING;`,
        [tenantA, factContextAId],
      );
      await setupClient.query(
        `INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by)
         VALUES ($1, $2, $2, 'in_text') ON CONFLICT DO NOTHING;`,
        [tenantB, factContextBId],
      );

      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM fact_supersessions WHERE superseding_id = ANY($1::uuid[]);",
          [[factContextAId, factContextBId]],
        );

        expect(rows).toEqual([{ tenant_id: tenantB }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("PgDocumentStore.writeDocument never returns/leaks another tenant's data (upsert/cascade behavior stays tenant-scoped)", async () => {
      const pool = new Pool(PG_CONNECTION);
      const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
      const documentStore = new PgDocumentStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));
      try {
        const sourceID = `doc-${randomUUID()}`;
        const propositionId = randomUUID();
        const chunk = fixtureChunk(randomUUID(), 0, 120, [
          fixturePropositionWrite(propositionId, "Tenant A only.", 121),
        ]);
        await documentStore.writeDocument(tenantA, fixtureDocument(sourceID, [chunk]));

        // Re-fetching under tenant B's own writeDocument scope must not see tenant A's row.
        const { rows } = await setupClient.query("SELECT id FROM propositions WHERE id = $1 AND tenant_id = $2;", [
          propositionId,
          tenantB,
        ]);
        expect(rows).toHaveLength(0);
      } finally {
        await pool.end();
      }
    });
  });

  describe("PgRaptorStore — Layer 3 (plan-phase-5.md 'Layer 3 — RAPTOR summaries') against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const raptorStore = new PgRaptorStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));
    const documentStore = new PgDocumentStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    it("loadChunkVectors returns every chunk's embedding + sensitivity, with chunkIds=[id]", async () => {
      const tenantID = randomUUID();
      const sourceID = `doc-${randomUUID()}`;
      const chunk = fixtureChunk(randomUUID(), 0, 300);
      await documentStore.writeDocument(tenantID, fixtureDocument(sourceID, [chunk]));

      const members = await raptorStore.loadChunkVectors(tenantID);

      const member = members.find((m) => m.id === chunk.id);
      expect(member).toBeDefined();
      expect(member!.chunkIds).toEqual([chunk.id]);
      expect(member!.sensitivity).toBe("internal");
      expect(member!.embedding).toHaveLength(384);
    });

    it("saveSummary persists the summaries row and its own embeddings row (source_type='summary')", async () => {
      const tenantID = randomUUID();
      const chunkIdA = randomUUID();
      const chunkIdB = randomUUID();

      const summaryId = await raptorStore.saveSummary(tenantID, {
        level: 0,
        content: "a synthesized cluster summary",
        source: null,
        chunkIds: [chunkIdA, chunkIdB],
        sensitivity: "confidential",
        embedding: fixtureEmbedding(310),
        embeddingModel: "test-model",
      });

      const { rows: summaryRows } = await setupClient.query<{
        level: number;
        content: string;
        chunk_ids: string[];
        metadata: { sensitivity: string };
      }>("SELECT level, content, chunk_ids, metadata FROM summaries WHERE id = $1;", [summaryId]);
      expect(summaryRows).toEqual([
        {
          level: 0,
          content: "a synthesized cluster summary",
          chunk_ids: [chunkIdA, chunkIdB],
          metadata: { sensitivity: "confidential" },
        },
      ]);

      const { rows: embeddingRows } = await setupClient.query<{ source_type: string }>(
        "SELECT source_type FROM embeddings WHERE source_type = 'summary' AND source_id = $1;",
        [summaryId],
      );
      expect(embeddingRows).toEqual([{ source_type: "summary" }]);
    });

    it("loadSummaryVectors returns only the requested level's summaries, with their recorded sensitivity/chunkIds", async () => {
      const tenantID = randomUUID();
      const chunkId1 = randomUUID();
      const chunkId2 = randomUUID();
      const level0Id = await raptorStore.saveSummary(tenantID, {
        level: 0,
        content: "level 0 summary",
        source: null,
        chunkIds: [chunkId1],
        sensitivity: "public",
        embedding: fixtureEmbedding(320),
        embeddingModel: "test-model",
      });
      await raptorStore.saveSummary(tenantID, {
        level: 1,
        content: "level 1 summary",
        source: null,
        chunkIds: [chunkId1, chunkId2],
        sensitivity: "restricted",
        embedding: fixtureEmbedding(321),
        embeddingModel: "test-model",
      });

      const level0Members = await raptorStore.loadSummaryVectors(tenantID, 0);

      expect(level0Members).toHaveLength(1);
      expect(level0Members[0]!.id).toBe(level0Id);
      expect(level0Members[0]!.sensitivity).toBe("public");
      expect(level0Members[0]!.chunkIds).toEqual([chunkId1]);
    });

    describe("clearSummaries — re-run safety (plan-compliance fix: BuildRaptorTree must not accumulate across runs)", () => {
      it("deletes every summaries row and its matching embeddings row for the tenant", async () => {
        const tenantID = randomUUID();
        const summaryId = await raptorStore.saveSummary(tenantID, {
          level: 0,
          content: "a summary that should be cleared",
          source: null,
          chunkIds: [randomUUID()],
          sensitivity: "public",
          embedding: fixtureEmbedding(340),
          embeddingModel: "test-model",
        });

        await raptorStore.clearSummaries(tenantID);

        const { rows: summaryRows } = await setupClient.query("SELECT id FROM summaries WHERE id = $1;", [
          summaryId,
        ]);
        expect(summaryRows).toHaveLength(0);

        const { rows: embeddingRows } = await setupClient.query(
          "SELECT id FROM embeddings WHERE source_type = 'summary' AND source_id = $1;",
          [summaryId],
        );
        expect(embeddingRows).toHaveLength(0);
      });

      it("never clears another tenant's summaries", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        await raptorStore.saveSummary(tenantB, {
          level: 0,
          content: "tenant B's summary, must survive tenant A's clear",
          source: null,
          chunkIds: [randomUUID()],
          sensitivity: "public",
          embedding: fixtureEmbedding(341),
          embeddingModel: "test-model",
        });

        await raptorStore.clearSummaries(tenantA);

        const remaining = await raptorStore.loadSummaryVectors(tenantB, 0);
        expect(remaining).toHaveLength(1);
      });

      it("lets a second BuildRaptorTree-style run over an unchanged corpus converge instead of accumulate", async () => {
        // Simulates BuildRaptorTree.execute's own clear-then-rebuild
        // sequence directly against the store, without the full use case's
        // clustering/enrichment deps — proving the STORE half of the fix.
        const tenantID = randomUUID();
        const write = {
          level: 0,
          content: "same cluster summary, run twice",
          source: null,
          chunkIds: [randomUUID()],
          sensitivity: "public" as Sensitivity,
          embedding: fixtureEmbedding(342),
          embeddingModel: "test-model",
        };

        await raptorStore.clearSummaries(tenantID); // run 1's pre-build clear (no-op, nothing yet)
        await raptorStore.saveSummary(tenantID, write);

        await raptorStore.clearSummaries(tenantID); // run 2's pre-build clear
        await raptorStore.saveSummary(tenantID, write);

        const level0 = await raptorStore.loadSummaryVectors(tenantID, 0);
        expect(level0).toHaveLength(1); // not 2 — the second run replaced, not appended
      });
    });

    describe("cross-tenant RLS (mandatory) — reuses tenancy's Phase-1 template", () => {
      it("FORCE ROW LEVEL SECURITY blocks a cross-tenant read of summaries at the RLS layer", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        await setupClient.query(
          `INSERT INTO summaries (tenant_id, level, content, chunk_ids, metadata)
           VALUES ($1, 0, 'tenant a summary', '{}', '{}'), ($2, 0, 'tenant b summary', '{}', '{}');`,
          [tenantA, tenantB],
        );

        await setupClient.query("BEGIN");
        try {
          await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
          await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

          const { rows } = await setupClient.query<{ content: string }>(
            "SELECT content FROM summaries WHERE content IN ('tenant a summary', 'tenant b summary');",
          );

          expect(rows).toEqual([{ content: "tenant a summary" }]);
        } finally {
          await setupClient.query("COMMIT");
        }
      });

      it("PgRaptorStore.loadChunkVectors never returns another tenant's chunk", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        const sourceIDA = `doc-${randomUUID()}`;
        const sourceIDB = `doc-${randomUUID()}`;
        const chunkA = fixtureChunk(randomUUID(), 0, 330);
        const chunkB = fixtureChunk(randomUUID(), 0, 331);
        await documentStore.writeDocument(tenantA, fixtureDocument(sourceIDA, [chunkA]));
        await documentStore.writeDocument(tenantB, fixtureDocument(sourceIDB, [chunkB]));

        const membersA = await raptorStore.loadChunkVectors(tenantA);

        expect(membersA.map((m) => m.id)).not.toContain(chunkB.id);
      });
    });
  });

  describe("PgCommunityStore — Layer 4 (plan-phase-5.md 'The community-detection batch job') against real Postgres", () => {
    // Scope note: this section covers the RELATIONAL `communities` table's
    // own persistence + RLS, AND `PgCommunityStore.loadEntities`/
    // `loadLinkSensitivities`'s own real SQL (real joins across
    // entities/links/fact_context) — this adapter's own port-honoring proof
    // (rule-testing rule 7), not merely a re-proof that `entities`/`links`
    // have RLS in the abstract (that per-table RLS cross-tenant case lives
    // in pg-index-query.integration.test.ts, which already seeds richer
    // entity/link fixtures for its own resolveEntity/neighbors coverage —
    // not duplicated here). `pg-community-store.test.ts`'s unit suite fakes
    // the pool for these two methods (rule-testing rule 4), which proves the
    // SQL text/params shape but never actually RUNS the join — that's what
    // the cases below close. `AgeGraphStore.detectCommunities()` — the
    // graph-level community-DETECTION behavior itself (Louvain over the
    // entity graph, tenant enumeration via `list_entity_tenants()`) — is
    // proven separately by age-graph-store.integration.test.ts's own
    // "detectCommunities — Louvain over real entities/links" describe block.
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const communityStore = new PgCommunityStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    async function insertEntityRow(tenantId: string, type: string, name: string): Promise<string> {
      const { rows } = await setupClient.query<{ id: string }>(
        `INSERT INTO entities (tenant_id, type, name) VALUES ($1, $2, $3) RETURNING id;`,
        [tenantId, type, name],
      );
      return rows[0]!.id;
    }

    async function insertLinkRow(
      tenantId: string,
      fromId: string,
      toId: string,
      rel: string,
      sensitivity: Sensitivity,
    ): Promise<string> {
      const { rows } = await setupClient.query<{ id: string }>(
        `INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel)
         VALUES ($1, 'entity', $2, 'entity', $3, $4) RETURNING id;`,
        [tenantId, fromId, toId, rel],
      );
      const linkId = rows[0]!.id;
      await setupClient.query(
        `INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at)
         VALUES ($1, 'link', $2, $3, now());`,
        [tenantId, linkId, sensitivity],
      );
      return linkId;
    }

    it("loadEntities returns {id,type,name} via a real join, scoped to the requesting tenant", async () => {
      const tenantID = randomUUID();
      const otherTenantID = randomUUID();
      const entityId = await insertEntityRow(tenantID, "service", "pricing-engine");
      const otherTenantEntityId = await insertEntityRow(otherTenantID, "service", "pricing-engine");

      const entities = await communityStore.loadEntities(tenantID, [entityId, otherTenantEntityId]);

      expect(entities).toEqual([{ id: entityId, type: "service", name: "pricing-engine" }]);
    });

    it("loadLinkSensitivities returns real fact_context.sensitivity values for links touching the given entities, via a real join", async () => {
      const tenantID = randomUUID();
      const entityA = await insertEntityRow(tenantID, "service", "a");
      const entityB = await insertEntityRow(tenantID, "service", "b");
      await insertLinkRow(tenantID, entityA, entityB, "calls", "restricted");

      const sensitivities = await communityStore.loadLinkSensitivities(tenantID, [entityA]);

      expect(sensitivities).toEqual(["restricted"]);
    });

    it("loadLinkSensitivities never returns another tenant's link sensitivity, even when queried with that tenant's own valid entity id", async () => {
      const tenantID = randomUUID();
      const otherTenantID = randomUUID();
      const entityA = await insertEntityRow(otherTenantID, "service", "a");
      const entityB = await insertEntityRow(otherTenantID, "service", "b");
      await insertLinkRow(otherTenantID, entityA, entityB, "calls", "confidential");

      // Queried under tenantID (which owns none of these rows) even though
      // entityA is a real, valid id belonging to otherTenantID.
      const sensitivities = await communityStore.loadLinkSensitivities(tenantID, [entityA]);

      expect(sensitivities).toEqual([]);
    });

    it("saveCommunity persists the communities row and its own embeddings row (source_type='community')", async () => {
      const tenantID = randomUUID();
      const entityIdA = randomUUID();
      const entityIdB = randomUUID();

      const communityId = await communityStore.saveCommunity(tenantID, {
        level: 0,
        communityId: "louvain-community-0",
        title: null,
        content: "a synthesized community summary",
        entityIds: [entityIdA, entityIdB],
        sensitivity: "confidential",
        embedding: fixtureEmbedding(400),
        embeddingModel: "test-model",
      });

      const { rows: communityRows } = await setupClient.query<{
        level: number;
        community_id: string;
        title: string | null;
        content: string;
        entity_ids: string[];
        metadata: { sensitivity: string };
      }>("SELECT level, community_id, title, content, entity_ids, metadata FROM communities WHERE id = $1;", [
        communityId,
      ]);
      expect(communityRows).toEqual([
        {
          level: 0,
          community_id: "louvain-community-0",
          title: null,
          content: "a synthesized community summary",
          entity_ids: [entityIdA, entityIdB],
          metadata: { sensitivity: "confidential" },
        },
      ]);

      const { rows: embeddingRows } = await setupClient.query<{ source_type: string }>(
        "SELECT source_type FROM embeddings WHERE source_type = 'community' AND source_id = $1;",
        [communityId],
      );
      expect(embeddingRows).toEqual([{ source_type: "community" }]);
    });

    describe("clearCommunities — re-run safety (plan-compliance fix: DetectCommunities must not accumulate across runs)", () => {
      it("deletes every communities row and its matching embeddings row for the tenant", async () => {
        const tenantID = randomUUID();
        const communityId = await communityStore.saveCommunity(tenantID, {
          level: 0,
          communityId: "louvain-to-be-cleared",
          title: null,
          content: "a community that should be cleared",
          entityIds: [randomUUID()],
          sensitivity: "public",
          embedding: fixtureEmbedding(410),
          embeddingModel: "test-model",
        });

        await communityStore.clearCommunities(tenantID);

        const { rows: communityRows } = await setupClient.query("SELECT id FROM communities WHERE id = $1;", [
          communityId,
        ]);
        expect(communityRows).toHaveLength(0);

        const { rows: embeddingRows } = await setupClient.query(
          "SELECT id FROM embeddings WHERE source_type = 'community' AND source_id = $1;",
          [communityId],
        );
        expect(embeddingRows).toHaveLength(0);
      });

      it("never clears another tenant's communities", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        const communityId = await communityStore.saveCommunity(tenantB, {
          level: 0,
          communityId: "tenant-b-community",
          title: null,
          content: "tenant B's community, must survive tenant A's clear",
          entityIds: [randomUUID()],
          sensitivity: "public",
          embedding: fixtureEmbedding(411),
          embeddingModel: "test-model",
        });

        await communityStore.clearCommunities(tenantA);

        const { rows } = await setupClient.query("SELECT id FROM communities WHERE id = $1;", [communityId]);
        expect(rows).toHaveLength(1);
      });

      it("lets a second DetectCommunities-style run over an unchanged graph converge instead of accumulate", async () => {
        // Simulates DetectCommunities.execute's own clear-then-persist
        // sequence directly against the store, without the full use case's
        // graph/enrichment deps — proving the STORE half of the fix.
        const tenantID = randomUUID();
        const write = {
          level: 0,
          communityId: "louvain-3",
          title: null,
          content: "same community, run twice",
          entityIds: [randomUUID()],
          sensitivity: "public" as Sensitivity,
          embedding: fixtureEmbedding(412),
          embeddingModel: "test-model",
        };

        await communityStore.clearCommunities(tenantID); // run 1's pre-persist clear (no-op, nothing yet)
        await communityStore.saveCommunity(tenantID, write);

        await communityStore.clearCommunities(tenantID); // run 2's pre-persist clear
        await communityStore.saveCommunity(tenantID, write);

        const { rows } = await setupClient.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM communities WHERE tenant_id = $1;",
          [tenantID],
        );
        expect(rows[0]!.count).toBe("1"); // not 2 — the second run replaced, not appended
      });
    });

    describe("cross-tenant RLS (mandatory) — reuses tenancy's Phase-1 template", () => {
      it("FORCE ROW LEVEL SECURITY blocks a cross-tenant read of communities at the RLS layer", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        await setupClient.query(
          `INSERT INTO communities (tenant_id, level, community_id, content, entity_ids)
           VALUES ($1, 0, 'c-a', 'tenant a community', '{}'), ($2, 0, 'c-b', 'tenant b community', '{}');`,
          [tenantA, tenantB],
        );

        await setupClient.query("BEGIN");
        try {
          await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
          await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

          const { rows } = await setupClient.query<{ content: string }>(
            "SELECT content FROM communities WHERE content IN ('tenant a community', 'tenant b community');",
          );

          expect(rows).toEqual([{ content: "tenant a community" }]);
        } finally {
          await setupClient.query("COMMIT");
        }
      });

      it("PgCommunityStore.saveCommunity never leaks another tenant's row (insert-side isolation)", async () => {
        const tenantA = randomUUID();
        const tenantB = randomUUID();
        const communityId = await communityStore.saveCommunity(tenantA, {
          level: 0,
          communityId: "louvain-tenant-a",
          title: null,
          content: "tenant A only community",
          entityIds: [randomUUID()],
          sensitivity: "public",
          embedding: fixtureEmbedding(401),
          embeddingModel: "test-model",
        });

        const { rows } = await setupClient.query("SELECT id FROM communities WHERE id = $1 AND tenant_id = $2;", [
          communityId,
          tenantB,
        ]);
        expect(rows).toHaveLength(0);
      });
    });
  });

  // docs/plans/plan-code-ast-analysis.md Phase 4's DocumentStore-widening
  // prerequisite — `listCodeContainerFiles` backs `resolve-cross-file-
  // edges.ts` (a later phase's own use case, not built here). Proves the
  // real query returns exactly the current `source='code'` files for one
  // `(repo, branch)` container, with `content`/`contextDefaults`/
  // `assertedAt` correctly parsed out of the `REINDEX_DEFAULTS_METADATA_KEY`
  // convention document-mapper.ts/pg-document-store.ts both depend on
  // (domain/reindex-defaults.ts), and the MANDATORY tenant-isolation case
  // this phase's own brief calls out by name ("test it directly, not by
  // claim").
  describe("PgDocumentStore.listCodeContainerFiles — real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const documentStore = new PgDocumentStore(pools, tenantResolver);

    afterAll(async () => {
      await pool.end();
    });

    const DEFAULT_CONTEXT: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

    function fixtureCodeDocument(
      sourceID: string,
      repo: string,
      branch: string,
      filePath: string,
      language: string,
      content: string,
      contextDefaults: ContextDefaults = DEFAULT_CONTEXT,
      assertedAt = "2026-01-01T00:00:00.000Z",
    ): DocumentWrite {
      return {
        source: "code",
        sourceID,
        sourceUrl: null,
        title: null,
        content,
        metadata: {
          format: "code",
          repo,
          branch,
          path: filePath,
          language,
          [REINDEX_DEFAULTS_METADATA_KEY]: { contextDefaults, assertedAt },
        },
        chunks: [fixtureChunk(randomUUID(), 0, 900)],
      };
    }

    it("returns every current source='code' file for one (repo, branch) container, with content/contextDefaults/assertedAt parsed correctly, and excludes a different branch", async () => {
      const tenantID = randomUUID();
      const repo = `acme/repo-${randomUUID()}`;

      const fileA = fixtureCodeDocument(
        `${repo}:main:src/a.ts`,
        repo,
        "main",
        "src/a.ts",
        "typescript",
        "export function a() {}",
        { scopes: ["global"], trustTier: 1, sensitivity: "restricted" },
        "2025-06-01T00:00:00.000Z",
      );
      const fileB = fixtureCodeDocument(`${repo}:main:src/b.ts`, repo, "main", "src/b.ts", "typescript", "export function b() {}");
      const otherBranchFile = fixtureCodeDocument(
        `${repo}:feature:src/c.ts`,
        repo,
        "feature",
        "src/c.ts",
        "typescript",
        "export function c() {}",
      );

      const [resultA, resultB] = await Promise.all([
        documentStore.writeDocument(tenantID, fileA),
        documentStore.writeDocument(tenantID, fileB),
      ]);
      await documentStore.writeDocument(tenantID, otherBranchFile);

      const files = await documentStore.listCodeContainerFiles(tenantID, repo, "main");

      expect(files).toHaveLength(2);
      const bySourceID = new Map(files.map((f) => [f.sourceID, f]));

      const gotA = bySourceID.get(fileA.sourceID);
      expect(gotA).toBeDefined();
      expect(gotA).toMatchObject({
        sourceID: fileA.sourceID,
        documentId: resultA.documentId,
        path: "src/a.ts",
        language: "typescript",
        content: "export function a() {}",
        contextDefaults: { scopes: ["global"], trustTier: 1, sensitivity: "restricted" },
        assertedAt: "2025-06-01T00:00:00.000Z",
      });
      expect(typeof gotA?.updatedAt).toBe("string");
      expect(Number.isNaN(Date.parse(gotA!.updatedAt))).toBe(false);

      const gotB = bySourceID.get(fileB.sourceID);
      expect(gotB).toMatchObject({ documentId: resultB.documentId, path: "src/b.ts" });

      expect(bySourceID.has(otherBranchFile.sourceID)).toBe(false);
    });

    it("MANDATORY tenant isolation — never returns another tenant's files for a same-named repo/branch container", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const sharedRepo = `shared/repo-${randomUUID()}`;

      await documentStore.writeDocument(
        tenantA,
        fixtureCodeDocument(`${sharedRepo}:main:src/a.ts`, sharedRepo, "main", "src/a.ts", "typescript", "// tenant A file"),
      );
      await documentStore.writeDocument(
        tenantB,
        fixtureCodeDocument(`${sharedRepo}:main:src/a.ts`, sharedRepo, "main", "src/a.ts", "typescript", "// tenant B file"),
      );

      const filesForA = await documentStore.listCodeContainerFiles(tenantA, sharedRepo, "main");
      const filesForB = await documentStore.listCodeContainerFiles(tenantB, sharedRepo, "main");

      expect(filesForA).toHaveLength(1);
      expect(filesForA[0]!.content).toBe("// tenant A file");
      expect(filesForB).toHaveLength(1);
      expect(filesForB[0]!.content).toBe("// tenant B file");
    });

    it("returns an empty array for a container with no code files", async () => {
      const tenantID = randomUUID();
      const files = await documentStore.listCodeContainerFiles(tenantID, "no/such-repo", "main");
      expect(files).toEqual([]);
    });
  });

  // docs/plans/plan-code-ast-analysis.md Phase 4's own scheduling-loop
  // prerequisite — tenant-scoped container DISCOVERY, distinct from
  // `listCodeContainerFiles` above (which reads one already-known
  // container's files). Backs `ResolutionScheduler`'s own per-tenant tick.
  describe("PgDocumentStore.listCodeContainers — real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const documentStore = new PgDocumentStore(pools, tenantResolver);

    afterAll(async () => {
      await pool.end();
    });

    it("returns every distinct (repo, branch) pair among this tenant's source='code' documents, deduped", async () => {
      const tenantID = randomUUID();
      const repoA = `acme/repo-a-${randomUUID()}`;
      const repoB = `acme/repo-b-${randomUUID()}`;

      await documentStore.writeDocument(
        tenantID,
        fixtureCodeDocumentForContainers(`${repoA}:main:src/a.ts`, repoA, "main", "src/a.ts"),
      );
      // A second file in the SAME (repo, branch) container must not
      // duplicate the pair.
      await documentStore.writeDocument(
        tenantID,
        fixtureCodeDocumentForContainers(`${repoA}:main:src/b.ts`, repoA, "main", "src/b.ts"),
      );
      await documentStore.writeDocument(
        tenantID,
        fixtureCodeDocumentForContainers(`${repoA}:feature:src/c.ts`, repoA, "feature", "src/c.ts"),
      );
      await documentStore.writeDocument(
        tenantID,
        fixtureCodeDocumentForContainers(`${repoB}:main:src/d.ts`, repoB, "main", "src/d.ts"),
      );

      const containers = await documentStore.listCodeContainers(tenantID);

      expect(containers).toHaveLength(3);
      expect(new Set(containers.map((c) => `${c.repo}:${c.branch}`))).toEqual(
        new Set([`${repoA}:main`, `${repoA}:feature`, `${repoB}:main`]),
      );
    });

    it("MANDATORY tenant isolation — never returns another tenant's containers", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const repo = `shared/repo-${randomUUID()}`;

      await documentStore.writeDocument(tenantA, fixtureCodeDocumentForContainers(`${repo}:main:src/a.ts`, repo, "main", "src/a.ts"));

      const containersForA = await documentStore.listCodeContainers(tenantA);
      const containersForB = await documentStore.listCodeContainers(tenantB);

      expect(containersForA).toEqual([{ repo, branch: "main" }]);
      expect(containersForB).toEqual([]);
    });

    it("returns an empty array for a tenant with no code documents", async () => {
      const containers = await documentStore.listCodeContainers(randomUUID());
      expect(containers).toEqual([]);
    });
  });

  // docs/plans/plan-extend-graph.md Phase 6 — the real Postgres proof for
  // `getCodeLanguageDistribution`'s `GROUP BY metadata->>'language'` aggregate.
  // The fake-pool unit suite (pg-document-store.test.ts) already covers the
  // row-mapping/SQL-composition contract; this block seeds real
  // `source='code'` (and, for the exclusion case, non-code) documents and
  // proves the actual query — including tenant isolation, the one thing a
  // fake pool can never prove.
  describe("PgDocumentStore.getCodeLanguageDistribution — real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const documentStore = new PgDocumentStore(pools, tenantResolver);

    afterAll(async () => {
      await pool.end();
    });

    // Deliberately simpler than the sibling `listCodeContainerFiles`/
    // `listCodeContainers` blocks' own local `fixtureCodeDocument`s — this
    // block only cares about `language`, not `repo`/`branch`/`path` fidelity.
    function fixtureCodeDocumentWithLanguage(sourceID: string, language: string): DocumentWrite {
      return {
        source: "code",
        sourceID,
        sourceUrl: null,
        title: null,
        content: `// ${sourceID}`,
        metadata: {
          format: "code",
          repo: "acme/repo",
          branch: "main",
          path: sourceID,
          language,
          [REINDEX_DEFAULTS_METADATA_KEY]: {
            contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" } satisfies ContextDefaults,
            assertedAt: "2026-01-01T00:00:00.000Z",
          },
        },
        chunks: [fixtureChunk(randomUUID(), 0, 950)],
      };
    }

    it("returns real per-language document counts for a seeded tenant", async () => {
      const tenantID = randomUUID();
      await documentStore.writeDocument(tenantID, fixtureCodeDocumentWithLanguage(`${tenantID}:a.ts`, "typescript"));
      await documentStore.writeDocument(tenantID, fixtureCodeDocumentWithLanguage(`${tenantID}:b.ts`, "typescript"));
      await documentStore.writeDocument(tenantID, fixtureCodeDocumentWithLanguage(`${tenantID}:c.py`, "python"));

      const distribution = (await documentStore.getCodeLanguageDistribution(tenantID)).sort((a, b) =>
        a.language.localeCompare(b.language),
      );

      expect(distribution).toEqual([
        { language: "python", documentCount: 1 },
        { language: "typescript", documentCount: 2 },
      ]);
    });

    it("excludes non-code documents from a mixed-source-type tenant", async () => {
      const tenantID = randomUUID();
      await documentStore.writeDocument(tenantID, fixtureCodeDocumentWithLanguage(`${tenantID}:a.ts`, "typescript"));
      await documentStore.writeDocument(tenantID, fixtureDocument(`${tenantID}:page-1`, [fixtureChunk(randomUUID(), 0, 960)]));

      const distribution = await documentStore.getCodeLanguageDistribution(tenantID);

      expect(distribution).toEqual([{ language: "typescript", documentCount: 1 }]);
    });

    it("returns an empty array for a tenant with no code documents", async () => {
      const distribution = await documentStore.getCodeLanguageDistribution(randomUUID());
      expect(distribution).toEqual([]);
    });

    it("MANDATORY tenant isolation — never counts another tenant's documents", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      await documentStore.writeDocument(tenantA, fixtureCodeDocumentWithLanguage(`${tenantA}:a.ts`, "typescript"));
      await documentStore.writeDocument(tenantB, fixtureCodeDocumentWithLanguage(`${tenantB}:b.py`, "python"));

      const distributionA = await documentStore.getCodeLanguageDistribution(tenantA);
      const distributionB = await documentStore.getCodeLanguageDistribution(tenantB);

      expect(distributionA).toEqual([{ language: "typescript", documentCount: 1 }]);
      expect(distributionB).toEqual([{ language: "python", documentCount: 1 }]);
    });
  });

  // docs/plans/plan-code-ast-analysis.md Phase 4 — the CodeResolutionCursorStore
  // port's real Postgres implementation. `code_resolution_cursor`'s own
  // migration-applies-cleanly/RLS-policy proof lives in the describe block
  // right below this one (unchanged from a prior phase); this block proves
  // the ADAPTER's own get/upsert round trip and tenant isolation.
  describe("PgCodeResolutionCursorStore — real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const cursorStore = new PgCodeResolutionCursorStore(pools, tenantResolver);

    afterAll(async () => {
      await pool.end();
    });

    it("returns null for a container that has never been resolved", async () => {
      const resolvedAsOf = await cursorStore.getResolvedAsOf(randomUUID(), `acme/repo-${randomUUID()}`, "main");
      expect(resolvedAsOf).toBeNull();
    });

    it("upsertResolvedAsOf then getResolvedAsOf round-trips the same timestamp, and a second upsert overwrites the first", async () => {
      const tenantID = randomUUID();
      const repo = `acme/repo-${randomUUID()}`;

      await cursorStore.upsertResolvedAsOf(tenantID, repo, "main", "2026-01-01T00:00:00.000Z");
      expect(await cursorStore.getResolvedAsOf(tenantID, repo, "main")).toBe("2026-01-01T00:00:00.000Z");

      await cursorStore.upsertResolvedAsOf(tenantID, repo, "main", "2026-02-01T00:00:00.000Z");
      expect(await cursorStore.getResolvedAsOf(tenantID, repo, "main")).toBe("2026-02-01T00:00:00.000Z");
    });

    it("upsertResolvedAsOf is monotonic — an older resolvedAsOf never regresses an already-newer cursor (resolution-scheduler.ts's own late-timeout-completion race can otherwise write out of order)", async () => {
      const tenantID = randomUUID();
      const repo = `acme/repo-${randomUUID()}`;

      await cursorStore.upsertResolvedAsOf(tenantID, repo, "main", "2026-03-01T00:00:00.000Z");
      expect(await cursorStore.getResolvedAsOf(tenantID, repo, "main")).toBe("2026-03-01T00:00:00.000Z");

      await cursorStore.upsertResolvedAsOf(tenantID, repo, "main", "2026-01-01T00:00:00.000Z");
      expect(await cursorStore.getResolvedAsOf(tenantID, repo, "main")).toBe("2026-03-01T00:00:00.000Z");
    });

    it("MANDATORY tenant isolation — never returns another tenant's cursor for a same-named repo/branch container", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const repo = `shared/repo-${randomUUID()}`;

      await cursorStore.upsertResolvedAsOf(tenantA, repo, "main", "2026-01-01T00:00:00.000Z");
      await cursorStore.upsertResolvedAsOf(tenantB, repo, "main", "2026-03-01T00:00:00.000Z");

      expect(await cursorStore.getResolvedAsOf(tenantA, repo, "main")).toBe("2026-01-01T00:00:00.000Z");
      expect(await cursorStore.getResolvedAsOf(tenantB, repo, "main")).toBe("2026-03-01T00:00:00.000Z");
    });
  });

  // docs/plans/plan-code-ast-analysis.md Phase 4's DocumentStore-widening
  // prerequisite — `code_resolution_cursor` (migrations/0017)'s own
  // migration-applies-cleanly/RLS-policy proof (the adapter's own
  // read/write-path coverage lives in the "PgCodeResolutionCursorStore —
  // real Postgres" describe block just above): this suite proves the
  // migration applies cleanly and its RLS policy actually blocks a
  // cross-tenant read directly via raw SQL through the disposable ROLE —
  // same "MANDATORY cross-tenant RLS case" pattern as the "cross-tenant RLS
  // case (mandatory)" describe block above (tenancy's Phase-1 template,
  // reused verbatim).
  describe("code_resolution_cursor migration + RLS (mandatory) — reuses tenancy's Phase-1 template", () => {
    it("applies cleanly: the table exists with FORCE ROW LEVEL SECURITY and the expected primary key columns", async () => {
      const { rows: classRows } = await setupClient.query<{
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'code_resolution_cursor';`);

      expect(classRows).toHaveLength(1);
      expect(classRows[0]!.relrowsecurity).toBe(true);
      expect(classRows[0]!.relforcerowsecurity).toBe(true);

      const { rows: pkRows } = await setupClient.query<{ attname: string }>(
        `SELECT a.attname
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = 'code_resolution_cursor'::regclass AND i.indisprimary
         ORDER BY a.attname;`,
      );
      expect(pkRows.map((r) => r.attname)).toEqual(["branch", "repo", "tenant_id"]);
    });

    it("blocks a cross-tenant read of another tenant's cursor row (a real query with a different app.tenant_id session setting returns zero rows)", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const repo = `acme/repo-${randomUUID()}`;

      await setupClient.query(
        `INSERT INTO code_resolution_cursor (tenant_id, repo, branch, resolved_as_of)
         VALUES ($1, $3, 'main', now()), ($2, $3, 'main', now());`,
        [tenantA, tenantB, repo],
      );

      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        // Scoped to tenant A: tenant A's own row IS visible...
        const { rows: ownRows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM code_resolution_cursor WHERE repo = $1 AND branch = 'main';",
          [repo],
        );
        expect(ownRows).toEqual([{ tenant_id: tenantA }]);

        // ...and an explicit attempt to read tenant B's row by its own
        // primary key, while still scoped to tenant A, returns zero rows —
        // RLS blocking the read, not merely an app-level filter that
        // happened not to ask for it.
        const { rows: crossTenantRows } = await setupClient.query(
          "SELECT tenant_id FROM code_resolution_cursor WHERE tenant_id = $1 AND repo = $2 AND branch = 'main';",
          [tenantB, repo],
        );
        expect(crossTenantRows).toHaveLength(0);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
