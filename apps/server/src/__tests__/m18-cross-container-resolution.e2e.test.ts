// The EIGHTEENTH system E2E (docs/plans/plan-workstream-d.md Phase 2's own testing brief, "Tests"
// > "E2E (fewest)": "index two fixture containers, run the resolution job, assert
// knowhow_related surfaces the cross-container calls edge. No E2E for the audit/deletion scripts
// — explicitly-invoked operator tooling, not a public entry point (rule-testing rule 8)").
// Mirrors m14-code-ast-analysis.e2e.test.ts's own real-Postgres+AGE, ephemeral-port,
// real-MCP-transport boot pattern almost exactly — the one thing this suite adds beyond m14 is a
// SECOND code container in the SAME tenant and building the real tenant-wide
// `CrossContainerCandidate[]` index (`TenantCandidateIndexBuilder`, Decision 16,
// docs/plans/plan-workstream-d.md Phase 1/2) before calling `ResolveCrossFileEdges.execute`, so
// that call exercises the real bare-specifier-against-another-container's-`package.json`-name
// path (`TypeScriptCrossFileResolver.resolveCrossContainerMatch`) rather than only the
// intra-container path m14 already covers.
//
// NOT RUN IN THIS SESSION — no Doppler-authenticated Postgres available here. Written completely
// and correctly per this file's own stated design; requires `docker compose up -d --wait postgres`
// (AGE-enabled image) plus real POSTGRES_* env vars to execute.
//
// Real dependencies throughout the actual property under test: a REAL `TreeSitterCodeParser`,
// `PgDocumentStore`/`AgeGraphStore`/`PgCodeResolutionCursorStore` (real Postgres + Apache AGE), a
// REAL `TypeScriptCrossFileResolver`, the REAL worker-thread-backed
// `CodeAnalysisWorkerThreadRunner`, the REAL `ResolveCrossFileEdges` use case, and a REAL
// `TenantCandidateIndexBuilder` building the cross-container candidate index from the two
// containers' own `listCodeContainers`/`listCodeContainerManifestFiles` reads — never a hand-built
// `CrossContainerCandidate[]` literal. `Embedder`/`Reranker` are the one deliberate fake at a
// cross-module port boundary (rule 4), same reasoning as m14's own header comment.
//
// IMPORTANT, per this repo's current implementation (verified by reading
// packages/code-analysis/src/adapters/typescript-cross-file-resolver.ts before writing this
// suite, not assumed): a cross-container bare-specifier match resolves `toQualifiedName: null` and
// a SYNTHETIC `toPath` (`${repo}:${branch}:#external-package:${packageName}`) — it points at a
// `file`-type entity naming the winning container + declared package name, NOT at a real symbol
// inside that other container (that resolver's own doc comment: "turning this sentinel into a
// real graph entity/reference... is explicitly the tenant-wide-index/orchestration step this
// phase defers"). This suite's assertion matches that real, current behavior exactly — it does
// NOT assert a `calls` edge to the actual `helper` symbol in the second container, which the
// system does not produce today.
//
// Requires the `postgres` compose service to be up, with the AGE-enabled image built
// (docker/postgres.Dockerfile):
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
  TenantCandidateIndexBuilder,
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

/** No embedding-model dependency — mirrors m14's identical `wordCountTokenizer`. */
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

// Container A: imports a bare specifier ("@acme/shared") that does not exist anywhere inside
// its own repoFiles — only container B's package.json (below) declares that name.
const MAIN_SOURCE = "import { helper } from '@acme/shared';\n\nexport function run() {\n  return helper();\n}\n";

// Container B: no TypeScript at all — a manifest-only container whose sole purpose is
// declaring the package name container A's bare specifier is matched against
// (TenantCandidateIndexBuilder's own algorithm reads ONLY package.json-basename files per
// container, never a full repoFiles read — packages/indexing/src/adapters/scheduler/
// tenant-candidate-index-builder.ts's own header comment).
const PACKAGE_MANIFEST_SOURCE = JSON.stringify({ name: "@acme/shared", version: "1.0.0" });

/** Deterministic, zero-I/O — this suite's property under test is the cross-container
 * candidate-index/resolution pipeline, not embedding-model quality/relevance. Mirrors m14's
 * identical `fakeEmbedder`. */
function fakeEmbedder(): Embedder {
  let seed = 0;
  return {
    embed: async () => Array.from({ length: 384 }, (_, i) => (i + seed++) / 1000),
    dimensions: 384,
    model: "fake-embedder-v1",
  };
}

/** Never a real LLM call — mirrors m14's identical `fakeEnricher`. */
function fakeEnricher(): Enricher {
  return {
    enrichChunk: async (): Promise<ChunkEnrichment> => ({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: async () => [],
    summarizeCluster: async () => {
      throw new Error("m18-e2e: summarizeCluster not exercised by this suite");
    },
    extractEntities: async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] }),
    summarizeCommunity: async () => {
      throw new Error("m18-e2e: summarizeCommunity not exercised by this suite");
    },
  };
}

/** Never actually invoked (this suite never calls `knowhow_search`) — mirrors m14's identical
 * `neverCalledReranker`. */
function neverCalledReranker(): Reranker {
  return {
    scorePairs: async () => {
      throw new Error("m18-e2e: reranker must never be called — this suite never calls knowhow_search");
    },
    model: "unused-reranker",
  };
}

/** Mirrors m14's identical `neverCalledQueryRewriter`. */
function neverCalledQueryRewriter(): QueryRewriter {
  return {
    hypotheticalAnswer: async () => {
      throw new Error("m18-e2e: queryRewriter must never be called — this suite never calls knowhow_search");
    },
  };
}

describe("m18 — cross-container resolution: index two containers -> resolve -> knowhow_related (real Postgres + AGE)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let mcpServer: { server: import("node:http").Server; close: () => Promise<void> };
  let mcpBaseURL: URL;
  let rawApiKeyToken: string;
  let tenantId: string;
  let repoA: string;
  let repoB: string;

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

    const provisioned = await provisionTenant.execute({ key: `m18-e2e-tenant-${randomUUID()}`, name: "M18 E2E Tenant" });
    tenantId = provisioned.tenant.id;
    repoA = `acme/consumer-repo-${randomUUID()}`;
    repoB = `acme/shared-repo-${randomUUID()}`;

    const issued = await issueApiKey.execute({ tenantId, accessLevel: "internal", subject: "m18-e2e-agent" });
    rawApiKeyToken = issued.token;

    // --- Real code-analysis pipeline wiring, mirroring apps/server/src/main.ts's own
    // ingest/resolution construction (same as m14). ---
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

    // --- Seed container A: one TypeScript file importing a bare specifier no local file
    // satisfies. Indexed through the PUBLIC, connector-facing DocumentIngest port — never raw
    // SQL (rule-testing rule 8). ---
    await documentIngest.indexDocument({
      tenantId,
      source: SOURCE,
      sourceID: `${repoA}:main:src/main.ts`,
      sourceUrl: null,
      title: null,
      content: MAIN_SOURCE,
      format: "code" as DocumentFormat,
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "typescript", path: "src/main.ts", repo: repoA, branch: "main" },
      contextDefaults: CONTEXT_DEFAULTS,
    });

    // --- Seed container B: manifest-only — its own package.json is the only file
    // TenantCandidateIndexBuilder ever reads for a container (never a full repoFiles read). No
    // TypeScript file lives in this container at all; this suite's own header comment explains
    // why that's fine given today's real (synthetic-toPath) cross-container resolution
    // behavior. ---
    await documentIngest.indexDocument({
      tenantId,
      source: SOURCE,
      sourceID: `${repoB}:main:package.json`,
      sourceUrl: null,
      title: null,
      content: PACKAGE_MANIFEST_SOURCE,
      format: "code" as DocumentFormat,
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "json", path: "package.json", repo: repoB, branch: "main" },
      contextDefaults: CONTEXT_DEFAULTS,
    });

    // --- Build the REAL tenant-wide cross-container candidate index (Decision 16) — never a
    // hand-built CrossContainerCandidate[] literal, so this suite actually exercises
    // TenantCandidateIndexBuilder's own listCodeContainers/listCodeContainerManifestFiles reads
    // against the two containers just seeded above. ---
    const crossFileResolver = new TypeScriptCrossFileResolver();
    await crossFileResolver.preload();
    const tenantCandidateIndexBuilder = new TenantCandidateIndexBuilder({
      documentStore,
      crossFileResolvers: [crossFileResolver],
    });
    const crossContainerCandidates = await tenantCandidateIndexBuilder.build(tenantId);

    // --- Phase 2's resolution job, called directly on container A only (the same
    // `ResolveCrossFileEdges.execute` the composition root's real `ResolutionScheduler` calls on
    // its own interval, now threaded with the real candidate index instead of `[]`) — mirrors
    // m14's identical "call directly, not through ResolutionScheduler's interval loop" choice
    // (that's a scheduling concern, covered by resolution-scheduler.test.ts's own unit suite;
    // this E2E's job is proving the PIPELINE). Container B has no TypeScript to resolve, so it is
    // never itself the target of a resolution run in this suite. ---
    const resolveCrossFileEdges = new ResolveCrossFileEdges({
      documentStore,
      cursorStore: new PgCodeResolutionCursorStore({ default: pool }, tenantResolver),
      crossFileResolvers: [crossFileResolver],
      graphStore,
      workerRunner: new CodeAnalysisWorkerThreadRunner(),
    });
    await resolveCrossFileEdges.execute(tenantId, repoA, "main", crossContainerCandidates);

    // --- The real read path + real mcp-server transport (same as m14). ---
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
    const client = new Client({ name: "m18-e2e-client", version: "0.0.0" });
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

  it("a bare specifier in container A matching container B's package.json name surfaces as a calls-related entity via knowhow_related on the calling function", async () => {
    const callerName = `${repoA}:main:src/main.ts#run`;
    // Per this file's own header comment: today's real resolver behavior resolves a
    // cross-container match to a SYNTHETIC `file`-type entity naming the winning container +
    // declared package name — never the actual `helper` symbol inside container B (this
    // resolver was never handed container B's own repoFiles, only its manifest-derived name).
    const expectedSyntheticTargetName = `${repoB}:main:#external-package:@acme/shared`;

    const result = await related(callerName);

    expect(result.entity.name).toBe(callerName);
    expect(result.related).toContainEqual(
      expect.objectContaining({
        entity: expect.objectContaining({ name: expectedSyntheticTargetName, type: "file" }),
        rel: "calls",
      }),
    );
  });
});
