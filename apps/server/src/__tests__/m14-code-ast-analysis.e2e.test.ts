// The FOURTEENTH system E2E (docs/plans/plan-code-ast-analysis.md Phase 4's
// own testing brief: "index a small fixture repository end-to-end (real
// IndexDocument calls), run the resolution job, then assert knowhow_related/
// GetRelated returns the expected cross-file calls edge — proves the whole
// pipeline, entry point to entry point"). Mirrors m8-context-intelligence.
// e2e.test.ts's own real-Postgres, ephemeral-port, real-MCP-transport boot
// pattern (`createMcpServer`, the same constructor m2-mvp-retrieval.e2e.
// test.ts drives).
//
// Real dependencies throughout the actual property under test: a REAL
// `TreeSitterCodeParser` (ingest-time AST extraction, Phase 3),
// `PgDocumentStore`/`AgeGraphStore`/`PgCodeResolutionCursorStore` (real
// Postgres + Apache AGE), a REAL `TypeScriptCrossFileResolver`, the REAL
// worker-thread-backed `CodeAnalysisWorkerThreadRunner`, and the REAL
// `ResolveCrossFileEdges` use case — called directly (not through
// `ResolutionScheduler`'s interval loop, which is a scheduling concern
// already covered by resolution-scheduler.test.ts's own unit suite; this
// E2E's job is proving the PIPELINE, not the timer). `Embedder`/`Reranker`
// are the one deliberate fake at a cross-module port boundary (rule 4) —
// this suite's property under test is the code-analysis/graph pipeline, not
// embedding-model quality, the same "fake at the port, real everywhere else"
// choice `code-analysis-pipeline.integration.test.ts`'s own `fakeEmbedder`
// already makes; `Reranker` is never invoked at all (this suite never calls
// `knowhow_search`) but `Search`'s constructor still requires one to satisfy
// `createMcpServer`'s deps.
//
// Requires the `postgres` compose service to be up, with the AGE-enabled
// image built (docker/postgres.Dockerfile):
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TreeSitterCodeParser, TypeScriptCrossFileResolver } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import type { ChunkEnrichment, EntityExtraction, Enricher, QueryRewriter } from "@knowhow/enrichment";
import { ApiKeyResolver, IssueApiKey, PgApiKeyIssuer, PgApiKeyStore, type IdentityResolver } from "@knowhow/identity";
import {
  AgeGraphStore,
  CodeAnalysisWorkerThreadRunner,
  DefaultChunker,
  DocumentIngestService,
  PgCodeResolutionCursorStore,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  ResolveCrossFileEdges,
  type ContextDefaults,
  type DocumentFormat,
  type DocumentIngest,
  type GraphStore,
  type IndexQuery,
} from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

/** No embedding-model dependency (mirrors `code-analysis-pipeline.
 * integration.test.ts`'s identical `wordCountTokenizer` — this suite has no
 * chunk-boundary assertion that cares about real subword tokenization). */
const wordCountTokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SOURCE = "code";
const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

const HELPER_SOURCE = "export function helper() {\n  return 42;\n}\n";
const MAIN_SOURCE = "import { helper } from './helper';\n\nexport function run() {\n  return helper();\n}\n";

/** Deterministic, zero-I/O — this suite's property under test is the
 * code-analysis/graph pipeline, not embedding-model quality/relevance (this
 * file's own header comment). Mirrors `code-analysis-pipeline.integration.
 * test.ts`'s identical `fakeEmbedder`. */
function fakeEmbedder(): Embedder {
  let seed = 0;
  return {
    embed: async () => Array.from({ length: 384 }, (_, i) => (i + seed++) / 1000),
    dimensions: 384,
    model: "fake-embedder-v1",
  };
}

/** Never a real LLM call (this suite's fixtures carry no entity-extraction
 * expectations — Phase 3's static AST path handles entities/relationships
 * for a Tier 1 `code` document with zero LLM calls). Mirrors `code-analysis-
 * pipeline.integration.test.ts`'s identical `fakeEnricher`. */
function fakeEnricher(): Enricher {
  return {
    enrichChunk: async (): Promise<ChunkEnrichment> => ({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: async () => [],
    summarizeCluster: async () => {
      throw new Error("m14-e2e: summarizeCluster not exercised by this suite");
    },
    extractEntities: async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] }),
    summarizeCommunity: async () => {
      throw new Error("m14-e2e: summarizeCommunity not exercised by this suite");
    },
  };
}

/** Never actually invoked (this suite never calls `knowhow_search`) — exists
 * only to satisfy `Search`'s constructor, which `createMcpServer`'s deps
 * require unconditionally. */
function neverCalledReranker(): Reranker {
  return {
    scorePairs: async () => {
      throw new Error("m14-e2e: reranker must never be called — this suite never calls knowhow_search");
    },
    model: "unused-reranker",
  };
}

/** Never actually invoked (same reasoning as `neverCalledReranker` above) —
 * `Search`'s constructor also requires a `QueryRewriter`. */
function neverCalledQueryRewriter(): QueryRewriter {
  return {
    hypotheticalAnswer: async () => {
      throw new Error("m14-e2e: queryRewriter must never be called — this suite never calls knowhow_search");
    },
  };
}

describe("m14 — code AST analysis: index -> resolve cross-file edges -> knowhow_related (real Postgres + AGE)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let mcpServer: { server: import("node:http").Server; close: () => Promise<void> };
  let mcpBaseURL: URL;
  let rawApiKeyToken: string;
  let resolveCrossFileEdges: ResolveCrossFileEdges;
  let tenantId: string;
  let repo: string;

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await runMigrations(setupClient);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const issueApiKey = new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });

    const provisioned = await provisionTenant.execute({ key: `m14-e2e-tenant-${randomUUID()}`, name: "M14 E2E Tenant" });
    tenantId = provisioned.tenant.id;
    repo = `acme/repo-${randomUUID()}`;

    const issued = await issueApiKey.execute({ tenantId, accessLevel: "internal", subject: "m14-e2e-agent" });
    rawApiKeyToken = issued.token;

    // --- Real code-analysis pipeline wiring, mirroring apps/server/src/
    // main.ts's own d.7 (ingest) and d.9b2 (resolution) construction. ---
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);
    const graphStore: GraphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);
    const codeParser = new TreeSitterCodeParser();
    await codeParser.preloadLanguage("typescript");

    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: fakeEnricher(),
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 5_000_000 },
    });

    // --- Seed a small fixture repository through the PUBLIC, connector-
    // facing DocumentIngest port — never raw SQL (rule-testing rule 8). ---
    await documentIngest.indexDocument({
      tenantId,
      source: SOURCE,
      sourceID: `${repo}:main:src/helper.ts`,
      sourceUrl: null,
      title: null,
      content: HELPER_SOURCE,
      format: "code" as DocumentFormat,
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/helper.ts", repo, branch: "main" },
      contextDefaults: CONTEXT_DEFAULTS,
    });
    await documentIngest.indexDocument({
      tenantId,
      source: SOURCE,
      sourceID: `${repo}:main:src/main.ts`,
      sourceUrl: null,
      title: null,
      content: MAIN_SOURCE,
      format: "code" as DocumentFormat,
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/main.ts", repo, branch: "main" },
      contextDefaults: CONTEXT_DEFAULTS,
    });

    // --- Phase 4's own resolution job, called directly (public entry point:
    // the same `ResolveCrossFileEdges.execute` the composition root's real
    // `ResolutionScheduler` calls on its own interval). ---
    const crossFileResolver = new TypeScriptCrossFileResolver();
    await crossFileResolver.preload();
    resolveCrossFileEdges = new ResolveCrossFileEdges({
      documentStore,
      cursorStore: new PgCodeResolutionCursorStore({ default: pool }, tenantResolver),
      crossFileResolvers: [crossFileResolver],
      graphStore,
      workerRunner: new CodeAnalysisWorkerThreadRunner(),
    });
    await resolveCrossFileEdges.execute(tenantId, repo, "main", []);

    // --- The real read path + real mcp-server transport. ---
    const indexQuery: IndexQuery = new PgIndexQuery({ default: pool }, tenantResolver, graphStore);
    const searchUseCase = new Search({
      embedder: fakeEmbedder(),
      queryRewriter: neverCalledQueryRewriter(),
      indexQuery,
      queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
      rankingPolicy: new RankingPolicy(),
      inferQueryContext: false,
      reranker: neverCalledReranker(),
    });
    const getRefUseCase = new GetRef({ indexQuery });
    const getRelatedUseCase = new GetRelated({ indexQuery });

    const apiKeyStore = new PgApiKeyStore(pool);
    const apiKeyResolver: IdentityResolver = new ApiKeyResolver(apiKeyStore, tenantResolver);

    mcpServer = createMcpServer(
      {
        search: searchUseCase,
        getRef: getRefUseCase,
        getRelated: getRelatedUseCase,
        identityResolver: apiKeyResolver,
        ...TEST_TOON_MCP_DEPS,
      },
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((resolve) => mcpServer.server.listen(0, "127.0.0.1", resolve));
    const address = mcpServer.server.address() as AddressInfo;
    mcpBaseURL = new URL(`http://127.0.0.1:${address.port}/mcp`);
  }, 60_000);

  afterAll(async () => {
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  async function related(entityRef: string): Promise<{
    entity: { ref: string; name: string; type: string };
    related: Array<{ entity: { ref: string; name: string; type: string }; rel: string }>;
  }> {
    const client = new Client({ name: "m14-e2e-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(mcpBaseURL, {
      requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } },
    });
    await client.connect(transport);
    try {
      const result = await client.callTool({
        name: "knowhow_related",
        arguments: { entity_ref: entityRef, entity_type: "symbol" },
      });
      expect(result.isError).not.toBe(true);
      const textBlock = (result.content as Array<{ type: string; text?: string }>).find((b) => b.type === "text");
      expect(textBlock?.text).toBeDefined();
      return JSON.parse(textBlock!.text!);
    } finally {
      await client.close();
    }
  }

  it("AC #2 — a TypeScript file calling a function imported from another file surfaces as a calls-related entity via knowhow_related on the calling function", async () => {
    const callerName = `${repo}:main:src/main.ts#run`;
    const targetName = `${repo}:main:src/helper.ts#helper`;

    const result = await related(callerName);

    expect(result.entity.name).toBe(callerName);
    expect(result.related).toContainEqual(
      expect.objectContaining({
        entity: expect.objectContaining({ name: targetName, type: "symbol" }),
        rel: "calls",
      }),
    );
  });

  it("a second resolution run with no file changes re-uses the cursor and re-parses nothing, and does not duplicate the related edge", async () => {
    const beforeResult = await resolveCrossFileEdges.execute(tenantId, repo, "main", []);
    expect(beforeResult.filesParsed).toBe(0);
    expect(beforeResult.filesSkippedByCursor).toBe(2);

    const result = await related(`${repo}:main:src/main.ts#run`);
    const callsEdges = result.related.filter((edge) => edge.rel === "calls");
    expect(callsEdges).toHaveLength(1);
  });
});
