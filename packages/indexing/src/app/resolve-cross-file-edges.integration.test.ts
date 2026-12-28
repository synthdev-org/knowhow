// Integration suite for `ResolveCrossFileEdges` (docs/plans/plan-code-ast-
// analysis.md Phase 4's own testing brief; docs/rules/rule-testing.md rule 7
// — real Postgres + Apache AGE, never a mock). Mirrors `code-analysis-
// pipeline.integration.test.ts`'s (Phase 3) own real-adapter wiring
// (PgDocumentStore/AgeGraphStore/PgEnrichmentLayerConfigStore + a real
// TreeSitterCodeParser), extended with this phase's own real adapters:
// PgCodeResolutionCursorStore, the real Node worker_threads
// CodeAnalysisWorkerRunner (needs `packages/indexing/dist/adapters/code-
// analysis/code-analysis-worker-thread.js` to already exist — run
// `pnpm run typecheck` first if this suite fails with
// `CodeAnalysisWorkerScriptNotFoundError`, exactly as CI's own Gate 1 ->
// Gate 3 ordering guarantees), and a real `TypeScriptCrossFileResolver`.
//
// Proves, per this phase's own testing requirements:
//   1. Against a real small fixture repo (2 TS files, a real relative
//      import), writes the expected `calls` link row via the EXISTING
//      `upsertEntities` write path (no new write path to separately verify).
//   2. A second run with no file changes re-reads the cursor and re-parses
//      NOTHING (the incremental property, directly tested).
//   3. No duplicate rows either way — forcing a second full pass (fresh
//      cursor) over the SAME unchanged files still produces exactly one
//      `calls` link (the `links` table's own UNIQUE constraint enforced
//      through the real write path).
//   4. The real write -> read round trip for a resolved cross-file edge's
//      `factContext`.
//   5. MANDATORY tenant isolation — two tenants each with a same-named
//      repo/branch container; one tenant's resolution run never reads the
//      other's files.
//
// Requires the `postgres` compose service to be up, with the AGE-enabled
// image built (docker/postgres.Dockerfile):
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { TreeSitterCodeParser, TypeScriptCrossFileResolver } from "@knowhow/code-analysis";

import { AgeGraphStore } from "../adapters/age/age-graph-store.js";
import { CodeAnalysisWorkerRunner } from "../adapters/code-analysis/code-analysis-worker-runner.js";
import { PgCodeResolutionCursorStore } from "../adapters/postgres/pg-code-resolution-cursor-store.js";
import { PgDocumentStore } from "../adapters/postgres/pg-document-store.js";
import { PgContainerIndexingPolicyStore } from "../adapters/postgres/pg-container-indexing-policy-store.js";
import { PgEnrichmentLayerConfigStore } from "../adapters/postgres/pg-enrichment-layer-config-store.js";
import type { TenantPoolMap } from "../adapters/postgres/pg-pool.js";
import { DefaultChunker } from "../domain/chunking/default-chunker.js";
import type { Tokenizer } from "../domain/ports.js";
import { IndexDocument, type IndexDocumentDeps } from "./index-document.js";
import { ResolveCrossFileEdges } from "./resolve-cross-file-edges.js";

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
  "0017_create_code_resolution_cursor.sql",
  "0020_add_document_ingest_fingerprint.sql",
  "0021_create_container_indexing_policy.sql",
  "0022_create_tenant_indexing_default.sql",
  "0023_add_document_container_policy_stamp.sql", "0027_documents_visibility.sql", "0028_documents_expires_at.sql", "0029_create_memory_costing_settings.sql",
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

/** Never a real LLM call — same convention as `code-analysis-pipeline.
 * integration.test.ts`'s own `fakeEnricher` (this suite's property under
 * test is `ResolveCrossFileEdges`'s own resolution/write path, not
 * enrichment/'s LLM behavior; ingest-time entity extraction for a Tier-1
 * language never calls this anyway — Phase 3's own zero-LLM-calls proof). */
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
  await client.query("DROP TABLE IF EXISTS code_resolution_cursor, cross_tenant_link_backup CASCADE;");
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

const HELPER_SOURCE = "export function helper() {\n  return 42;\n}\n";
const MAIN_SOURCE = "import { helper } from './helper';\n\nexport function run() {\n  return helper();\n}\n";

describe("indexing/app — ResolveCrossFileEdges (real Postgres + AGE)", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });

  const documentStore = new PgDocumentStore(pools, tenantResolver);
  const graphStore = new AgeGraphStore(pools, tenantResolver);
  const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore(pools, tenantResolver);
  const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore(pools, tenantResolver);
  const cursorStore = new PgCodeResolutionCursorStore(pools, tenantResolver);
  const codeParser = new TreeSitterCodeParser();
  const crossFileResolver = new TypeScriptCrossFileResolver();

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS age;");

    await dropAllTables(setupClient);
    await setupClient.query("SELECT ag_catalog.drop_graph('kb_graph', true);").catch(() => {
      // No pre-existing graph — fine.
    });

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    await codeParser.preloadLanguage("typescript");
    await crossFileResolver.preload();
  }, 60_000);

  afterAll(async () => {
    await pool.end();
    await setupClient.query("SELECT ag_catalog.drop_graph('kb_graph', true);").catch(() => {
      // Nothing to drop — fine.
    });
    await dropAllTables(setupClient);
    await setupClient.end();
  }, 60_000);

  function makeIndexDocument(dedup?: IndexDocumentDeps["dedup"], onDedupOutcome?: IndexDocumentDeps["onDedupOutcome"]): IndexDocument {
    const deps: IndexDocumentDeps = {
      chunker: new DefaultChunker(wordCountTokenizer, {
        code: { targetTokens: 64, prefixReserveTokens: 0, overlapTokens: 0 },
      }),
      enricher: fakeEnricher(),
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 5_000_000 },
      ...(dedup ? { dedup, onDedupOutcome } : {}),
    };
    return new IndexDocument(deps);
  }

  async function indexFixtureRepo(tenantID: string, repo: string, useCase = makeIndexDocument(), helperSource = HELPER_SOURCE): Promise<void> {
    await useCase.execute({
      tenantId: tenantID,
      source: "code",
      sourceID: `${repo}:main:src/helper.ts`,
      sourceUrl: null,
      title: null,
      content: helperSource,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/helper.ts", repo, branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });
    await useCase.execute({
      tenantId: tenantID,
      source: "code",
      sourceID: `${repo}:main:src/main.ts`,
      sourceUrl: null,
      title: null,
      content: MAIN_SOURCE,
      format: "code",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/main.ts", repo, branch: "main" },
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });
  }

  async function callsLinksFor(tenantID: string): Promise<Array<{ from_name: string; to_name: string; epistemic_status: string; sensitivity: string }>> {
    const { rows } = await setupClient.query<{ from_name: string; to_name: string; epistemic_status: string; sensitivity: string }>(
      `SELECT e_from.name AS from_name, e_to.name AS to_name, fc.epistemic_status, fc.sensitivity
       FROM links l
       JOIN entities e_from ON e_from.id = l.from_id
       JOIN entities e_to ON e_to.id = l.to_id
       JOIN fact_context fc ON fc.subject_type = 'link' AND fc.subject_id = l.id
       WHERE l.tenant_id = $1 AND l.rel = 'calls'
       ORDER BY e_from.name ASC, e_to.name ASC;`,
      [tenantID],
    );
    return rows;
  }

  function makeResolveCrossFileEdges(): ResolveCrossFileEdges {
    return new ResolveCrossFileEdges({
      documentStore,
      cursorStore,
      crossFileResolvers: [crossFileResolver],
      graphStore,
      workerRunner: new CodeAnalysisWorkerRunner(),
    });
  }

  it("re-resolves a skipped caller's edge after only the imported file changed (dedup enforce)", async () => {
    const tenantID = randomUUID();
    const decisions: string[] = [];
    const indexer = makeIndexDocument({ store: documentStore, chunkerId: "c", salt: "", mode: "enforce" }, (o) => decisions.push(o.decision));
    const resolve = makeResolveCrossFileEdges();
    await indexFixtureRepo(tenantID, "skip-repo", indexer);
    await resolve.execute(tenantID, "skip-repo", "main", []);
    decisions.length = 0;

    await indexFixtureRepo(tenantID, "skip-repo", indexer, `// changed\n${HELPER_SOURCE}`);
    const second = await resolve.execute(tenantID, "skip-repo", "main", []);

    expect(decisions).toEqual(["write_fingerprint_changed", "unchanged_skip"]);
    expect(second).toMatchObject({ filesParsed: 2, importsResolved: 1, fileWriteFailures: 0 });
    expect(await callsLinksFor(tenantID)).toHaveLength(1);
  });

  it("AC #2 — a calling function's file importing a function from another file resolves to a real 'calls' link, with a valid persisted factContext (write -> read round trip)", async () => {
    const tenantID = randomUUID();
    const repo = `acme/repo-${randomUUID()}`;
    await indexFixtureRepo(tenantID, repo);

    const resolveCrossFileEdges = makeResolveCrossFileEdges();
    const result = await resolveCrossFileEdges.execute(tenantID, repo, "main", []);

    expect(result.importsResolved).toBe(1);
    expect(result.languageFailures).toBe(0);
    expect(result.fileWriteFailures).toBe(0);
    // docs/plans/plan-extend-graph.md Phase 3 — a real successful run against
    // real Postgres carries a non-negative durationMs (unit coverage already
    // proves the fake-clock arithmetic; this proves the real `now()` default
    // wiring end-to-end).
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    const links = await callsLinksFor(tenantID);
    expect(links).toEqual([
      {
        from_name: `${repo}:main:src/main.ts#run`,
        to_name: `${repo}:main:src/helper.ts#helper`,
        epistemic_status: "stated",
        sensitivity: "internal",
      },
    ]);
  });

  it("a second run with no file changes re-reads the cursor and re-parses nothing (the incremental property)", async () => {
    const tenantID = randomUUID();
    const repo = `acme/repo-${randomUUID()}`;
    await indexFixtureRepo(tenantID, repo);

    const resolveCrossFileEdges = makeResolveCrossFileEdges();
    const firstRun = await resolveCrossFileEdges.execute(tenantID, repo, "main", []);
    expect(firstRun.filesParsed).toBe(2);

    const secondRun = await resolveCrossFileEdges.execute(tenantID, repo, "main", []);
    expect(secondRun.filesParsed).toBe(0);
    expect(secondRun.filesSkippedByCursor).toBe(2);

    // No duplicate rows from the second (no-op) run.
    const links = await callsLinksFor(tenantID);
    expect(links).toHaveLength(1);
  });

  it("produces no duplicate rows across two FULL passes over the same unchanged files (idempotent write, same UNIQUE constraint links already enforces)", async () => {
    const tenantID = randomUUID();
    const repo = `acme/repo-${randomUUID()}`;
    await indexFixtureRepo(tenantID, repo);

    // Two separate instances, each with no cursor row yet (never called
    // before) -> each does a full pass, independent of the other's cursor.
    await makeResolveCrossFileEdges().execute(tenantID, repo, "main", []);
    await cursorStore.upsertResolvedAsOf(tenantID, repo, "main", "2020-01-01T00:00:00.000Z"); // force a second full pass
    await makeResolveCrossFileEdges().execute(tenantID, repo, "main", []);

    const links = await callsLinksFor(tenantID);
    expect(links).toHaveLength(1);
  });

  it("MANDATORY tenant isolation — a resolution run for one tenant never reads (or writes edges for) another tenant's same-named repo/branch container", async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const sharedRepo = `shared/repo-${randomUUID()}`;

    await indexFixtureRepo(tenantA, sharedRepo);
    await indexFixtureRepo(tenantB, sharedRepo);

    await makeResolveCrossFileEdges().execute(tenantA, sharedRepo, "main", []);

    const linksForA = await callsLinksFor(tenantA);
    const linksForB = await callsLinksFor(tenantB);
    expect(linksForA).toHaveLength(1);
    expect(linksForB).toHaveLength(0);
  });
});
