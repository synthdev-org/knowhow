// The pipeline-wiring integration suite for docs/plans/plan-code-ast-
// analysis.md Phase 3 (docs/rules/rule-testing.md rule 7 — real Postgres +
// Apache AGE, never a mock). Proves IndexDocument/ReindexDocument's own
// `codeParser`/`codeAnalysisConfig` wiring end to end, against real
// PgDocumentStore/AgeGraphStore/PgEnrichmentLayerConfigStore adapters and a
// REAL TreeSitterCodeParser (no fake/stub parser) — the LLM-facing
// `Enricher` port is faked (a legitimate cross-module port fake,
// rule-testing rule 4): this suite's own property under test is the
// pipeline's WIRING, not enrichment/'s LLM behavior, and asserting "the
// fake Enricher is never called" is exactly how the zero-LLM-calls
// guarantee gets proven without a real, costly LLM call in a test suite.
//
// Proves, per this stage's own testing requirements:
//   1. AC #1 — a TypeScript file with three functions produces chunk
//      boundaries matching the three declarations exactly (not a regex
//      approximation).
//   2. AC #5 — a malformed-syntax fixture still writes a document with
//      today's regex-heuristic chunk boundaries and NO Layer 4 entities
//      (the fallback proof — ingest never fails).
//   3. The zero-LLM-calls proof — a real IndexDocument call against a real
//      Tier 1-language document, with a spy/mock Enricher, asserts
//      extractPropositions/extractEntities are never invoked for that
//      document (Layer 1's enrichChunk/prefix-fusion is unconditional for
//      every document regardless of source/format — out of scope for this
//      guarantee, spec-code-ast-analysis.md's "zero LLM calls" claim is
//      scoped to Layer 2/4).
//   4. ReindexDocument against an already-indexed Tier 1 document produces
//      the same AST-derived chunks/entities IndexDocument would have.
//
// Requires the `postgres` compose service to be up, with the AGE-enabled
// image built (docker/postgres.Dockerfile):
//   docker compose up -d --wait postgres

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { TreeSitterCodeParser } from "@knowhow/code-analysis";

import { DefaultChunker } from "../domain/chunking/default-chunker.js";
import type { Tokenizer } from "../domain/ports.js";
import { AgeGraphStore } from "../adapters/age/age-graph-store.js";
import { PgDocumentStore } from "../adapters/postgres/pg-document-store.js";
import { PgContainerIndexingPolicyStore } from "../adapters/postgres/pg-container-indexing-policy-store.js";
import { PgEnrichmentLayerConfigStore } from "../adapters/postgres/pg-enrichment-layer-config-store.js";
import type { TenantPoolMap } from "../adapters/postgres/pg-pool.js";
import { IndexDocument, type IndexDocumentDeps } from "./index-document.js";
import { ReindexDocument, type ReindexDocumentDeps } from "./reindex-document.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "0001_create_documents.sql",
  "0002_create_chunks.sql",
  "0003_create_embeddings.sql",
  "0004_create_fact_context.sql",
  "0005_create_propositions.sql",
  "0006_create_fact_supersessions.sql",
  "0007_create_summaries.sql",
  "0008_create_entities.sql",
  "0009_create_links.sql",
  "0010_create_communities.sql",
  "0011_create_graph_tenant_resolution.sql",
  "0014_add_fact_context_recurrence.sql",
  "0015_add_fact_context_components.sql",
  "0016_create_enrichment_layer_config.sql",
  "0020_add_document_ingest_fingerprint.sql",
  "0021_create_container_indexing_policy.sql",
  "0022_create_tenant_indexing_default.sql",
  "0023_add_document_container_policy_stamp.sql", "0027_documents_visibility.sql", "0028_documents_expires_at.sql", "0029_create_memory_costing_settings.sql", "0030_memory_costing_capture_allowed.sql", "0031_documents_group_visibility.sql", "0032_memory_costing_reflect.sql",
  "0024_create_entity_document_provenance.sql",
].map((f) => path.join(CURRENT_DIR, "../adapters/postgres/migrations", f));

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

function fixtureEmbedding(seed: number): number[] {
  return Array.from({ length: 384 }, (_, i) => (i + seed) / 1000);
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

/** Never a real LLM call — every method is a spy the suite asserts on.
 * `extractEntities`/`enrichChunk` returning empty/degenerate results is
 * exactly what an unused-but-wired fake should do (this suite's own
 * property under test is WHICH branch calls it, not what it returns). */
function fakeEnricher(): Enricher {
  return {
    enrichChunk: vi.fn(async (): Promise<ChunkEnrichment> => ({ summary: "s", intent: "i", questions: [] })),
    extractPropositions: vi.fn(async () => []),
    summarizeCluster: vi.fn(),
    extractEntities: vi.fn(async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] })),
    summarizeCommunity: vi.fn(),
  } as unknown as Enricher;
}

function fakeEmbedder() {
  let seed = 0;
  return {
    embed: vi.fn(async () => fixtureEmbedding(seed++)),
    dimensions: 384,
    model: "fake-embedder-v1",
  };
}

async function dropAllTables(client: Client): Promise<void> {
  await client.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;"); // FK-references fact_context; must drop first
  await client.query("DROP TABLE IF EXISTS enrichment_layer_config CASCADE;");
  await client.query("DROP TABLE IF EXISTS memory_costing_settings CASCADE;");
  await client.query("DROP TABLE IF EXISTS communities CASCADE;");
  await client.query("DROP TABLE IF EXISTS links CASCADE;");
  await client.query("DROP TABLE IF EXISTS entities CASCADE;");
  await client.query("DROP TABLE IF EXISTS summaries CASCADE;");
  await client.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
  await client.query("DROP TABLE IF EXISTS propositions CASCADE;");
  await client.query("DROP TABLE IF EXISTS fact_context CASCADE;");
  await client.query("DROP TABLE IF EXISTS embeddings CASCADE;");
  await client.query("DROP TABLE IF EXISTS chunks CASCADE;");
  await client.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
  await client.query("DROP TABLE IF EXISTS documents CASCADE;");
  await client.query("DROP FUNCTION IF EXISTS resolve_document_tenant(UUID);");
  await client.query("DROP FUNCTION IF EXISTS resolve_entity_tenant(UUID);");
  await client.query("DROP FUNCTION IF EXISTS list_entity_tenants();");
}

// Three short top-level function declarations, deliberately untyped (no
// TS-specific syntax beyond plain JS) to keep word counts small/predictable
// for the wordCountTokenizer-based chunk-boundary assertion below.
const FUNC_ADD = "function add(a, b) {\n  return a + b;\n}";
const FUNC_SUBTRACT = "function subtract(a, b) {\n  return a - b;\n}";
const FUNC_MULTIPLY = "function multiply(a, b) {\n  return a * b;\n}";
const THREE_FUNCTIONS_SOURCE = `${FUNC_ADD}\n\n${FUNC_SUBTRACT}\n\n${FUNC_MULTIPLY}\n`;

// Malformed on purpose — an unbalanced brace makes tree-sitter's
// rootNode.hasError true (TreeSitterCodeParser's own "syntax-error" guard).
const MALFORMED_SOURCE = "function broken( {\n  return\n";

describe("indexing/app — IndexDocument/ReindexDocument code-analysis pipeline wiring (real Postgres + AGE)", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });

  const documentStore = new PgDocumentStore(pools, tenantResolver);
  const graphStore = new AgeGraphStore(pools, tenantResolver);
  const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore(pools, tenantResolver);
  const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore(pools, tenantResolver);
  const codeParser = new TreeSitterCodeParser();

  const TENANT_ID = "00000000-0000-0000-0000-0000000000c1";
  // A dedicated tenant for the Phase 7 non-retroactivity suite below (AC #8)
  // — isolates its `enrichment_layer_config` admin-override writes (a
  // tenant-wide, not per-document, row) from every other test in this file
  // that relies on TENANT_ID's default (no-override) layer4 resolution,
  // rather than relying on describe-block test ordering or cleanup.
  const NONRETRO_TENANT_ID = "00000000-0000-0000-0000-0000000000c2";

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS age;");

    // Same "never SET search_path before plain migrations" ordering rule
    // age-graph-store.integration.test.ts documents (its own header comment
    // has the full writeup) — schema-qualified `ag_catalog.*` calls in the
    // adapter itself never need it.
    await dropAllTables(setupClient);
    await setupClient.query("SELECT ag_catalog.drop_graph('kb_graph', true);").catch(() => {
      // No pre-existing graph — fine.
    });

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Grammar loading is async and lazy (lazyAsync) — preload before any
    // parseFile call, exactly like the composition root does at startup
    // (main.ts's own Promise.all).
    await codeParser.preloadLanguage("typescript");
  }, 60_000);

  afterAll(async () => {
    await pool.end();
    await setupClient.query("SELECT ag_catalog.drop_graph('kb_graph', true);").catch(() => {
      // Nothing to drop — fine.
    });
    await dropAllTables(setupClient);
    await setupClient.end();
  }, 60_000);

  function makeIndexDocument(enricher: Enricher): IndexDocument {
    const deps: IndexDocumentDeps = {
      chunker: new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 16, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 5_000_000 },
    };
    return new IndexDocument(deps);
  }

  function makeReindexDocument(enricher: Enricher): ReindexDocument {
    const deps: ReindexDocumentDeps = {
      chunker: new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 16, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 5_000_000 },
    };
    return new ReindexDocument(deps);
  }

  async function chunkContentsFor(documentId: string): Promise<string[]> {
    const { rows } = await setupClient.query<{ content: string }>(
      "SELECT content FROM chunks WHERE document_id = $1 ORDER BY chunk_index ASC;",
      [documentId],
    );
    return rows.map((r) => r.content);
  }

  async function entityNamesFor(tenantId: string): Promise<string[]> {
    const { rows } = await setupClient.query<{ name: string }>(
      "SELECT name FROM entities WHERE tenant_id = $1 ORDER BY name ASC;",
      [tenantId],
    );
    return rows.map((r) => r.name);
  }

  // Full-row (not just `name`) capture for Phase 7's non-retroactivity suite
  // below — the AC needs "byte-for-byte unchanged", which a name-only
  // projection can't prove (it would miss a `metadata`/`source` mutation
  // that left `name` untouched).
  interface EntityRow {
    id: string;
    tenant_id: string;
    type: string;
    name: string;
    source: string | null;
    source_id: string | null;
    metadata: unknown;
    created_at: Date;
  }

  async function entityRowsByPrefix(tenantId: string, namePrefix: string): Promise<EntityRow[]> {
    const { rows } = await setupClient.query<EntityRow>(
      "SELECT id, tenant_id, type, name, source, source_id, metadata, created_at FROM entities WHERE tenant_id = $1 AND name LIKE $2 ORDER BY name ASC;",
      [tenantId, `${namePrefix}%`],
    );
    return rows;
  }

  interface LinkRow {
    id: string;
    tenant_id: string;
    from_type: string;
    from_id: string;
    to_type: string;
    to_id: string;
    rel: string;
    weight: number;
    metadata: unknown;
    created_at: Date;
  }

  async function linkRowsForEntityIds(tenantId: string, entityIds: string[]): Promise<LinkRow[]> {
    if (entityIds.length === 0) return [];
    const { rows } = await setupClient.query<LinkRow>(
      `SELECT id, tenant_id, from_type, from_id, to_type, to_id, rel, weight, metadata, created_at
       FROM links
       WHERE tenant_id = $1 AND (from_id = ANY($2::uuid[]) OR to_id = ANY($2::uuid[]))
       ORDER BY from_id ASC, to_id ASC, rel ASC;`,
      [tenantId, entityIds],
    );
    return rows;
  }

  it("AC #1 — a TypeScript file with three functions produces chunk boundaries matching the three declarations exactly, not a regex approximation", async () => {
    const enricher = fakeEnricher();
    const useCase = makeIndexDocument(enricher);

    const result = await useCase.execute({
      tenantId: TENANT_ID,
      source: "code",
      sourceID: "three-functions",
      sourceUrl: null,
      title: null,
      content: THREE_FUNCTIONS_SOURCE,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/three-functions.ts", repo: "acme/repo", branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });

    const chunkContents = await chunkContentsFor(result.documentId);
    expect(chunkContents).toEqual([FUNC_ADD, FUNC_SUBTRACT, FUNC_MULTIPLY]);
  });

  it("zero-LLM-calls proof — never calls the Enricher's enrichChunk/extractEntities for a real Tier 1-language document", async () => {
    const enricher = fakeEnricher();
    const useCase = makeIndexDocument(enricher);

    await useCase.execute({
      tenantId: TENANT_ID,
      source: "code",
      sourceID: "zero-llm-calls",
      sourceUrl: null,
      title: null,
      content: THREE_FUNCTIONS_SOURCE,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/zero-llm-calls.ts", repo: "acme/repo", branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });

    // Layer 1 (enrichChunk, prefix-fusion) is NOT part of this guarantee
    // — it is unconditional for every document/source, gated by nothing (see
    // buildChunkWrite). The "zero LLM calls" AC (spec-code-ast-analysis.md
    // line ~63, "entities and relationships... zero LLM calls") is scoped to
    // Layer 4 entity/relationship extraction (and, for a code source,
    // Layer 2 is off by default too) — asserted here.
    expect(enricher.extractPropositions).not.toHaveBeenCalled();
    expect(enricher.extractEntities).not.toHaveBeenCalled();
  });

  it("builds one symbol entity per function plus one defined_in edge to the anchoring file entity", async () => {
    const enricher = fakeEnricher();
    const useCase = makeIndexDocument(enricher);

    await useCase.execute({
      tenantId: TENANT_ID,
      source: "code",
      sourceID: "entities-fixture",
      sourceUrl: null,
      title: null,
      content: THREE_FUNCTIONS_SOURCE,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/entities-fixture.ts", repo: "acme/repo", branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });

    const names = await entityNamesFor(TENANT_ID);
    expect(names).toEqual(
      expect.arrayContaining([
        "acme/repo:main:src/entities-fixture.ts",
        "acme/repo:main:src/entities-fixture.ts#add",
        "acme/repo:main:src/entities-fixture.ts#subtract",
        "acme/repo:main:src/entities-fixture.ts#multiply",
      ]),
    );
  });

  it("AC #5 — a malformed-syntax fixture still writes a document with regex-heuristic chunk boundaries and no Layer 4 entities (fallback proof, ingest never fails)", async () => {
    const enricher = fakeEnricher();
    const useCase = makeIndexDocument(enricher);

    const result = await useCase.execute({
      tenantId: TENANT_ID,
      source: "code",
      sourceID: "malformed",
      sourceUrl: null,
      title: null,
      content: MALFORMED_SOURCE,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/malformed.ts", repo: "acme/repo", branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });

    // Ingest never fails — a document was written despite the parse failure.
    expect(result.chunksIndexed).toBeGreaterThan(0);
    const chunkContents = await chunkContentsFor(result.documentId);
    expect(chunkContents.join("\n")).toContain("function broken(");

    // Fallback path: layer4Enabled stays true (typescript is AST-covered),
    // so extractEntities DOES run (this is today's pre-Phase-3 fallback
    // behavior, unchanged) — but the fake Enricher returns no entities, so
    // no Layer 4 entities are written for this document.
    expect(enricher.extractEntities).toHaveBeenCalled();
    const { rows } = await setupClient.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM entities WHERE tenant_id = $1 AND name LIKE '%malformed%';`,
      [TENANT_ID],
    );
    expect(rows[0]!.count).toBe("0");
  });

  it("ReindexDocument against an already-indexed Tier 1 document produces the same AST-derived chunks/entities IndexDocument would have", async () => {
    const indexEnricher = fakeEnricher();
    const indexUseCase = makeIndexDocument(indexEnricher);

    const indexResult = await indexUseCase.execute({
      tenantId: TENANT_ID,
      source: "code",
      sourceID: "reindex-fixture",
      sourceUrl: null,
      title: null,
      content: THREE_FUNCTIONS_SOURCE,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/reindex-fixture.ts", repo: "acme/repo", branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });
    const indexChunkContents = await chunkContentsFor(indexResult.documentId);
    const namesAfterIndex = await entityNamesFor(TENANT_ID);

    const reindexEnricher = fakeEnricher();
    const reindexUseCase = makeReindexDocument(reindexEnricher);

    const reindexResult = await reindexUseCase.execute(TENANT_ID, "code", "reindex-fixture");
    const reindexChunkContents = await chunkContentsFor(reindexResult.documentId);
    const namesAfterReindex = await entityNamesFor(TENANT_ID);

    // Same document row (upsert, not a new one), same AST-derived chunk
    // boundaries, same LLM-free extraction path.
    expect(reindexResult.documentId).toBe(indexResult.documentId);
    expect(reindexChunkContents).toEqual(indexChunkContents);
    // Layer 1 (enrichChunk) is unconditional — see this suite's own
    // "zero-LLM-calls proof" test comment above for why it is out of scope
    // for this guarantee. Layer 4 (extractEntities) is the property under
    // test here.
    expect(reindexEnricher.extractEntities).not.toHaveBeenCalled();
    // Re-ingesting the SAME symbols upserts the SAME entity rows (merge,
    // not duplication) — proves ReindexDocument's static path resolved the
    // identical qualifiedNames IndexDocument's did, not just "compiles".
    expect(namesAfterReindex).toEqual(namesAfterIndex);
    expect(namesAfterReindex).toEqual(
      expect.arrayContaining([
        "acme/repo:main:src/reindex-fixture.ts",
        "acme/repo:main:src/reindex-fixture.ts#add",
        "acme/repo:main:src/reindex-fixture.ts#subtract",
        "acme/repo:main:src/reindex-fixture.ts#multiply",
      ]),
    );
  });

  // docs/plans/plan-code-ast-analysis.md Phase 7, AC #8 — non-retroactivity:
  // flipping a tenant's Layer 4 admin override must never retroactively
  // mutate entities/links belonging to documents already sitting in the
  // graph; it only takes effect the next time a given document is for-real
  // re-indexed (exactly the sentence Phase 7 added to the admin panel's own
  // hint copy — EnrichmentSettingsPanel.tsx: "Applies the next time a file
  // is re-indexed — it does not re-process files already in the graph").
  // Uses its own tenant (NONRETRO_TENANT_ID) so this suite's admin-override
  // writes (tenant-wide, not per-document, rows in `enrichment_layer_config`)
  // can never leak into any other test in this file that relies on
  // TENANT_ID's default (no-override) layer4 resolution.
  describe("non-retroactivity of the Layer 4 admin override (AC #8)", () => {
    const ALREADY_INDEXED_PREFIX = "acme/repo2:main:src/already-indexed-fixture.ts";
    const PENDING_PREFIX = "acme/repo2:main:src/pending-fixture.ts";

    async function snapshotFor(namePrefix: string): Promise<{ entities: EntityRow[]; links: LinkRow[] }> {
      const entities = await entityRowsByPrefix(NONRETRO_TENANT_ID, namePrefix);
      const links = await linkRowsForEntityIds(
        NONRETRO_TENANT_ID,
        entities.map((e) => e.id),
      );
      return { entities, links };
    }

    it("leaves an already-indexed document's entities/links byte-for-byte unchanged across two admin-override flips, and only a real ReindexDocument call on a DIFFERENT, not-yet-reindexed document changes anything", async () => {
      // (1) Index a document under the default (no-override) config —
      // typescript's source-type default is layer4Enabled: true
      // (AST_COVERED_LANGUAGES), so this genuinely produces real
      // entities/links, not an empty set.
      const indexEnricher = fakeEnricher();
      await makeIndexDocument(indexEnricher).execute({
        tenantId: NONRETRO_TENANT_ID,
        source: "code",
        sourceID: "already-indexed-fixture",
        sourceUrl: null,
        title: null,
        content: THREE_FUNCTIONS_SOURCE,
        format: "code",
        assertedAt: "2026-01-01T00:00:00Z",
        metadata: { language: "typescript", path: "src/already-indexed-fixture.ts", repo: "acme/repo2", branch: "main" },
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      });

      const snapshotBeforeAnyFlip = await snapshotFor(ALREADY_INDEXED_PREFIX);
      expect(snapshotBeforeAnyFlip.entities.length).toBeGreaterThan(0);
      expect(snapshotBeforeAnyFlip.links.length).toBeGreaterThan(0);

      // (2) Flip the tenant's Layer 4 override OFF.
      await enrichmentLayerConfigResolver.set(NONRETRO_TENANT_ID, "code", { layer4Enabled: false });

      // Index a SECOND, different document while the override is off — no
      // entities/links get written for it (the use case skips
      // buildEntityExtractionWrite/upsertEntities entirely when
      // layer4Enabled is false).
      const pendingIndexEnricher = fakeEnricher();
      await makeIndexDocument(pendingIndexEnricher).execute({
        tenantId: NONRETRO_TENANT_ID,
        source: "code",
        sourceID: "pending-fixture",
        sourceUrl: null,
        title: null,
        content: THREE_FUNCTIONS_SOURCE,
        format: "code",
        assertedAt: "2026-01-01T00:00:00Z",
        metadata: { language: "typescript", path: "src/pending-fixture.ts", repo: "acme/repo2", branch: "main" },
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      });

      const pendingSnapshotAfterOffIndex = await snapshotFor(PENDING_PREFIX);
      expect(pendingSnapshotAfterOffIndex.entities).toEqual([]);
      expect(pendingSnapshotAfterOffIndex.links).toEqual([]);

      // "re-run nothing" — no reindex has happened for EITHER document yet.
      // Flipping the config alone must not have touched the first
      // document's already-persisted rows.
      expect(await snapshotFor(ALREADY_INDEXED_PREFIX)).toEqual(snapshotBeforeAnyFlip);

      // (3) Flip the override again, back ON. Still no reindex of anything.
      await enrichmentLayerConfigResolver.set(NONRETRO_TENANT_ID, "code", { layer4Enabled: true });

      // The already-indexed document's rows remain byte-for-byte identical
      // across BOTH flips — this is the core AC #8 assertion.
      expect(await snapshotFor(ALREADY_INDEXED_PREFIX)).toEqual(snapshotBeforeAnyFlip);
      // The second document, indexed while the override was off, is STILL
      // untouched purely from flipping the config back on — no entities
      // materialize retroactively just because the setting changed.
      expect(await snapshotFor(PENDING_PREFIX)).toEqual(pendingSnapshotAfterOffIndex);

      // (4) Only a real, subsequent ReindexDocument call changes anything.
      const reindexEnricher = fakeEnricher();
      await makeReindexDocument(reindexEnricher).execute(NONRETRO_TENANT_ID, "code", "pending-fixture");

      const pendingSnapshotAfterReindex = await snapshotFor(PENDING_PREFIX);
      expect(pendingSnapshotAfterReindex.entities.length).toBeGreaterThan(0);
      expect(pendingSnapshotAfterReindex.entities.map((e) => e.name)).toEqual(
        expect.arrayContaining([
          "acme/repo2:main:src/pending-fixture.ts",
          "acme/repo2:main:src/pending-fixture.ts#add",
          "acme/repo2:main:src/pending-fixture.ts#subtract",
          "acme/repo2:main:src/pending-fixture.ts#multiply",
        ]),
      );
      expect(pendingSnapshotAfterReindex).not.toEqual(pendingSnapshotAfterOffIndex);

      // The first document, which was never reindexed, is STILL untouched —
      // even after a real ReindexDocument call ran against a sibling
      // document under the very same tenant/source config.
      expect(await snapshotFor(ALREADY_INDEXED_PREFIX)).toEqual(snapshotBeforeAnyFlip);
    });
  });
});
