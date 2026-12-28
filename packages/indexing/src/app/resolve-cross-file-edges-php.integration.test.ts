// Integration suite for `ResolveCrossFileEdges` + `PhpCrossFileResolver` (docs/plans/plan-code-
// ast-analysis.md Phase 5's own testing brief; docs/rules/rule-testing.md rule 7 — real Postgres
// + Apache AGE, never a mock). Mirrors `resolve-cross-file-edges.integration.test.ts`'s (Phase 4)
// real-adapter wiring exactly, swapped to a small real PHP fixture repo (a `composer.json` PSR-4
// map plus two `.php` files) and a real `PhpCrossFileResolver` — proves AC #2 for PHP: a calling
// function's file importing a class from another file (via PSR-4) resolves to a real 'calls'
// link, with a valid persisted `factContext`. The generic incremental/idempotent/tenant-isolation
// properties are already proven once, generically, by Phase 4's TS suite (the dispatch design
// this phase's ResolveCrossFileEdges needed zero changes for) — re-proving them per language here
// would duplicate assertions rather than verify new wiring (rule-testing.md's own pyramid
// red flag), so this file covers only what's genuinely new: PhpCrossFileResolver's own PSR-4
// resolution logic, exercised through the real end-to-end pipeline.
//
// Requires the `postgres` compose service to be up, with the AGE-enabled image built
// (docker/postgres.Dockerfile): docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { PhpCrossFileResolver, TreeSitterCodeParser } from "@knowhow/code-analysis";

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

const COMPOSER_JSON = JSON.stringify({ autoload: { "psr-4": { "Acme\\Pricing\\": "src/Pricing/" } } });
const CALCULATOR_SOURCE = "<?php\n\nnamespace Acme\\Pricing;\n\nclass Calculator\n{\n    public function total(): int\n    {\n        return 42;\n    }\n}\n";
const INVOICE_SOURCE =
  "<?php\n\nuse Acme\\Pricing\\Calculator;\n\nclass InvoiceService\n{\n    public function charge(): int\n    {\n        return Calculator();\n    }\n}\n";

describe("indexing/app — ResolveCrossFileEdges + PhpCrossFileResolver (real Postgres + AGE)", () => {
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
  const crossFileResolver = new PhpCrossFileResolver();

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

    await codeParser.preloadLanguage("php");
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

  function makeIndexDocument(): IndexDocument {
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
    };
    return new IndexDocument(deps);
  }

  async function indexFixtureRepo(tenantID: string, repo: string): Promise<void> {
    const useCase = makeIndexDocument();
    const files: Array<{ path: string; language: string; content: string }> = [
      { path: "composer.json", language: "json", content: COMPOSER_JSON },
      { path: "src/Pricing/Calculator.php", language: "php", content: CALCULATOR_SOURCE },
      { path: "src/InvoiceService.php", language: "php", content: INVOICE_SOURCE },
    ];
    for (const file of files) {
      await useCase.execute({
        tenantId: tenantID,
        source: "code",
        sourceID: `${repo}:main:${file.path}`,
        sourceUrl: null,
        title: null,
        content: file.content,
        format: "code",
        assertedAt: "2026-01-01T00:00:00Z",
        metadata: { language: file.language, path: file.path, repo, branch: "main" },
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      });
    }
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

  it("AC #2 — a PHP use statement resolved via PSR-4 produces a real 'calls' link, with a valid persisted factContext (write -> read round trip)", async () => {
    const tenantID = randomUUID();
    const repo = `acme/repo-${randomUUID()}`;
    await indexFixtureRepo(tenantID, repo);

    const resolveCrossFileEdges = new ResolveCrossFileEdges({
      documentStore,
      cursorStore,
      crossFileResolvers: [crossFileResolver],
      graphStore,
      workerRunner: new CodeAnalysisWorkerRunner(),
    });
    const result = await resolveCrossFileEdges.execute(tenantID, repo, "main", []);

    expect(result.importsResolved).toBe(1);
    expect(result.languageFailures).toBe(0);
    expect(result.fileWriteFailures).toBe(0);

    const links = await callsLinksFor(tenantID);
    expect(links).toEqual([
      {
        from_name: `${repo}:main:src/InvoiceService.php#InvoiceService.charge`,
        to_name: `${repo}:main:src/Pricing/Calculator.php#Calculator`,
        epistemic_status: "stated",
        sensitivity: "internal",
      },
    ]);
  });
});
