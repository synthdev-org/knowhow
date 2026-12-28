// Integration suite for docs/plans/plan-code-ast-analysis.md Phase 6's own acceptance criterion
// (AC #7): "for at least one shipped Tier 2 language: two functions in one file where one calls
// the other produce both `entities` rows and a `calls` edge between them (intra-file extraction
// works, same as Tier 1); the same file's cross-file import produces zero resolved edge after the
// resolution job runs." Repeated here for EVERY shipped Tier 2 language
// (ruby, java, rust, c, cpp, csharp, kotlin, swift) — Phase 6's own "Tests" subsection: "Each
// subsequently-shipped Tier 2 language repeats this same check before being considered done."
//
// Mirrors code-analysis-pipeline.integration.test.ts's (Phase 3) and resolve-cross-file-edges.
// integration.test.ts's (Phase 4) own real-adapter wiring (rule-testing.md rule 7 — real Postgres
// + Apache AGE, never a mock): PgDocumentStore/AgeGraphStore/PgEnrichmentLayerConfigStore/
// PgCodeResolutionCursorStore + a real TreeSitterCodeParser + the real CodeAnalysisWorkerRunner.
// `crossFileResolvers: []` below is deliberate, not an oversight. AMENDED (docs/plans/
// plan-extend-graph.md Phase 9, 2026-09-25): Java and Kotlin now DO have real `CrossFileResolver`
// adapters (`java-cross-file-resolver.ts`/`kotlin-cross-file-resolver.ts`) — the "no adapter file
// exists for any of them" framing this comment originally made is no longer true for those two.
// Their own fixtures below are kept in this suite regardless, and still pass unchanged with
// `crossFileResolvers: []`: each fixture's cross-file-looking import (`com.example.util.Helper`)
// has no matching file anywhere in the fixture's own small `repoFiles`, so even a REAL
// `JavaCrossFileResolver`/`KotlinCrossFileResolver` would drop it (external/unresolvable, per that
// resolver's own "dropped, never guessed" contract) — this suite's assertion never actually
// depended on the resolver being ABSENT, only on the import being genuinely unresolvable, so it
// stays a valid `ResolveCrossFileEdges.execute` boundary-behavior check for these two languages'
// fixtures. `java-cross-file-resolver.test.ts`/`kotlin-cross-file-resolver.test.ts` are the real,
// current, additive coverage for those two languages' actual cross-file resolution. The remaining
// six languages here (ruby, rust, c, cpp, csharp, swift) are unaffected — their own `[]` still
// means what this comment always said: no adapter file exists for any of them, so an empty list
// here is the honest wiring a real composition root would also have. The assertion that matters
// for all eight is that `ResolveCrossFileEdges.execute` still runs to completion, resolves zero
// imports for this suite's own fixtures, and reports zero language failures.
//
// The "intra-file calls edge" half of AC #7 does NOT need ResolveCrossFileEdges at all — it is
// produced entirely at ingest time by `buildStaticEntityExtractionWrite` (ingest-pipeline.ts),
// which turns every `DeclaredSymbol.localCalls` entry resolved within the SAME file into a
// `calls` link, independent of tier. This suite's own value is proving that fact stays true for
// Tier 2 too, AND that a real `ResolveCrossFileEdges` run against a Tier 2 file's cross-file-
// looking import (`require_relative`/`import`/`use`/`#include`/`using`) adds NO further edges.
//
// Requires the `postgres` compose service to be up, with the AGE-enabled image built
// (docker/postgres.Dockerfile): docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { TreeSitterCodeParser } from "@knowhow/code-analysis";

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

/** Never a real LLM call — same convention as the other code-analysis integration suites. Layer 4
 * for an AST-covered `code` document never calls this anyway (Phase 3's own zero-LLM-calls
 * proof); wired only because `IndexDocumentDeps` requires an `Enricher`. */
function fakeEnricher(): Enricher {
  return {
    enrichChunk: async (): Promise<ChunkEnrichment> => ({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: async () => [],
    summarizeCluster: async () => {
      throw new Error("not used in this suite");
    },
    extractEntities: async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] }),
    summarizeCommunity: async () => {
      throw new Error("not used in this suite");
    },
  } as unknown as Enricher;
}

function fakeEmbedder() {
  let seed = 0;
  return {
    embed: async () => fixtureEmbedding(seed++),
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

interface Tier2Fixture {
  language: string;
  path: string;
  /** Contains BOTH an intra-file call (add_and_double calling add) AND a cross-file-looking
   * import/include/use statement — the exact AC #7 shape. */
  content: string;
  callerSuffix: string; // qualifiedName suffix of the calling symbol
  calleeSuffix: string; // qualifiedName suffix of the called symbol
}

const FIXTURES: Tier2Fixture[] = [
  {
    language: "ruby",
    path: "src/calculator.rb",
    content: [
      "require_relative './helper'",
      "",
      "class Calculator",
      "  def add(a, b)",
      "    a + b",
      "  end",
      "",
      "  def add_and_double(a, b)",
      "    x = add(a, b)",
      "    x * 2",
      "  end",
      "end",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.add_and_double",
    calleeSuffix: "Calculator.add",
  },
  {
    language: "java",
    path: "src/Calculator.java",
    content: [
      "package com.example;",
      "",
      "import com.example.util.Helper;",
      "",
      "public class Calculator {",
      "    public int add(int a, int b) {",
      "        return a + b;",
      "    }",
      "",
      "    public int addAndDouble(int a, int b) {",
      "        return add(a, b) * 2;",
      "    }",
      "}",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.addAndDouble",
    calleeSuffix: "Calculator.add",
  },
  {
    language: "rust",
    path: "src/calculator.rs",
    content: [
      "use std::collections::HashMap;",
      "",
      "struct Calculator {",
      "    value: i32,",
      "}",
      "",
      "impl Calculator {",
      "    fn add(&self, a: i32, b: i32) -> i32 {",
      "        a + b",
      "    }",
      "",
      "    fn add_and_double(&self, a: i32, b: i32) -> i32 {",
      "        self.add(a, b) * 2",
      "    }",
      "}",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.add_and_double",
    calleeSuffix: "Calculator.add",
  },
  {
    language: "c",
    path: "src/calculator.c",
    content: [
      '#include "helper.h"',
      "",
      "int add(int a, int b) {",
      "    return a + b;",
      "}",
      "",
      "int add_and_double(int a, int b) {",
      "    return add(a, b) * 2;",
      "}",
      "",
    ].join("\n"),
    callerSuffix: "add_and_double",
    calleeSuffix: "add",
  },
  {
    language: "cpp",
    path: "src/calculator.cpp",
    content: [
      '#include "helper.h"',
      "",
      "class Calculator {",
      "public:",
      "    int add(int a, int b) {",
      "        return a + b;",
      "    }",
      "",
      "    int addAndDouble(int a, int b) {",
      "        return add(a, b) * 2;",
      "    }",
      "};",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.addAndDouble",
    calleeSuffix: "Calculator.add",
  },
  {
    language: "csharp",
    path: "src/Calculator.cs",
    content: [
      "using Example.Util;",
      "",
      "namespace Example {",
      "    public class Calculator {",
      "        public int Add(int a, int b) {",
      "            return a + b;",
      "        }",
      "",
      "        public int AddAndDouble(int a, int b) {",
      "            return Add(a, b) * 2;",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.AddAndDouble",
    calleeSuffix: "Calculator.Add",
  },
  {
    language: "kotlin",
    path: "src/Calculator.kt",
    content: [
      "import com.example.util.Helper",
      "",
      "class Calculator {",
      "    fun add(a: Int, b: Int): Int {",
      "        return a + b",
      "    }",
      "",
      "    fun addAndDouble(a: Int, b: Int): Int {",
      "        return add(a, b) * 2",
      "    }",
      "}",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.addAndDouble",
    calleeSuffix: "Calculator.add",
  },
  {
    language: "swift",
    path: "src/Calculator.swift",
    content: [
      "import Helper",
      "",
      "class Calculator {",
      "    func add(a: Int, b: Int) -> Int {",
      "        return a + b",
      "    }",
      "",
      "    func addAndDouble(a: Int, b: Int) -> Int {",
      "        return add(a: a, b: b) * 2",
      "    }",
      "}",
      "",
    ].join("\n"),
    callerSuffix: "Calculator.addAndDouble",
    calleeSuffix: "Calculator.add",
  },
];

describe("indexing/app — Tier 2 language boundary (real Postgres + AGE): AC #7 for every shipped Tier 2 language", () => {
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

    await Promise.all(FIXTURES.map((f) => codeParser.preloadLanguage(f.language)));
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

  function makeResolveCrossFileEdges(): ResolveCrossFileEdges {
    return new ResolveCrossFileEdges({
      documentStore,
      cursorStore,
      // Deliberately empty — no CrossFileResolver is ever registered for a Tier 2 language (this
      // file's own header comment explains why this is the honest wiring, not an omission).
      crossFileResolvers: [],
      graphStore,
      workerRunner: new CodeAnalysisWorkerRunner(),
    });
  }

  async function callsLinksFor(tenantID: string): Promise<Array<{ from_name: string; to_name: string }>> {
    const { rows } = await setupClient.query<{ from_name: string; to_name: string }>(
      `SELECT e_from.name AS from_name, e_to.name AS to_name
       FROM links l
       JOIN entities e_from ON e_from.id = l.from_id
       JOIN entities e_to ON e_to.id = l.to_id
       WHERE l.tenant_id = $1 AND l.rel = 'calls'
       ORDER BY e_from.name ASC, e_to.name ASC;`,
      [tenantID],
    );
    return rows;
  }

  it.each(FIXTURES)(
    "AC #7 — $language: intra-file call produces entities + a calls edge; the file's cross-file-looking import resolves to ZERO edges",
    async (fixture) => {
      const tenantID = randomUUID();
      const repo = `acme/repo-${randomUUID()}`;
      const branch = "main";

      const indexResult = await makeIndexDocument().execute({
        tenantId: tenantID,
        source: "code",
        sourceID: `${repo}:${branch}:${fixture.path}`,
        sourceUrl: null,
        title: null,
        content: fixture.content,
        format: "code",
        assertedAt: "2026-01-01T00:00:00Z",
        metadata: { language: fixture.language, path: fixture.path, repo, branch },
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      });
      expect(indexResult.chunksIndexed).toBeGreaterThan(0);

      // (1) Intra-file extraction: both entities exist, and the calls edge between them exists —
      // produced entirely at ingest time (buildStaticEntityExtractionWrite), independent of tier.
      const fileEntityName = `${repo}:${branch}:${fixture.path}`;
      const callerQualifiedName = `${fileEntityName}#${fixture.callerSuffix}`;
      const calleeQualifiedName = `${fileEntityName}#${fixture.calleeSuffix}`;

      const linksBeforeResolution = await callsLinksFor(tenantID);
      expect(linksBeforeResolution).toEqual([{ from_name: callerQualifiedName, to_name: calleeQualifiedName }]);

      // (2) Cross-file resolution: the SAME file's cross-file-looking import/include/use
      // statement is never even attempted (no CrossFileResolver registered for this language) —
      // zero imports resolved, zero language failures (not attempted-and-failed).
      const resolveResult = await makeResolveCrossFileEdges().execute(tenantID, repo, branch, []);
      expect(resolveResult.importsResolved).toBe(0);
      expect(resolveResult.languageFailures).toBe(0);
      expect(resolveResult.fileWriteFailures).toBe(0);

      // No new edges materialized from the resolution job — still exactly the one intra-file
      // `calls` link from step (1).
      const linksAfterResolution = await callsLinksFor(tenantID);
      expect(linksAfterResolution).toEqual(linksBeforeResolution);
    },
  );
});
