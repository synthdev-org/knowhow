// The TWENTY-FIRST system E2E — docs/plans/plan-workstream-d.md Phase 3's own "Tests" section:
// "One small real fixture-container-pair integration test per language through the real
// orchestration" for Python, which a gap-check found was never actually written (Phase 3 shipped
// the resolver behavior itself, plus unit coverage, but no per-language E2E/integration test
// through the real orchestration). Mirrors m18-cross-container-resolution.e2e.test.ts's exact
// structure — real Postgres+AGE, real TreeSitterCodeParser, the real PythonCrossFileResolver, the
// real TenantCandidateIndexBuilder, the real ResolveCrossFileEdges use case, real knowhow_related
// MCP call — swapped to Python's `pyproject.toml`/absolute-import syntax.
//
// NOT RUN IN THIS SESSION — no Doppler-authenticated Postgres available here. Written completely
// and correctly per this file's own stated design; requires `docker compose up -d --wait postgres`
// (AGE-enabled image) plus real POSTGRES_* env vars to execute.
//
// Real dependencies throughout the actual property under test: a REAL `TreeSitterCodeParser`,
// `PgDocumentStore`/`AgeGraphStore`/`PgCodeResolutionCursorStore` (real Postgres + Apache AGE), a
// REAL `PythonCrossFileResolver`, the REAL worker-thread-backed `CodeAnalysisWorkerThreadRunner`,
// the REAL `ResolveCrossFileEdges` use case, and a REAL `TenantCandidateIndexBuilder` building the
// cross-container candidate index from the two containers' own `listCodeContainers`/
// `listCodeContainerManifestFiles` reads — never a hand-built `CrossContainerCandidate[]` literal.
// `Embedder`/`Reranker` are the one deliberate fake at a cross-module port boundary (rule 4), same
// reasoning as m14/m18's own header comments. No `manifestExtractionRunner` is wired here — this
// suite only ever hands `PythonCrossFileResolver` a `pyproject.toml`-shaped candidate manifest
// (never a `setup.py`), so the optional worker-thread-backed `setup.py` extraction path this
// resolver's own constructor option describes is never reached; per that option's own doc comment,
// its absence degrades to "no candidate" for a manifest it WOULD have covered, never a crash — not
// a gap in this suite's own coverage.
//
// IMPORTANT, per this repo's current implementation (verified by reading
// packages/code-analysis/src/adapters/python-cross-file-resolver.ts before writing this suite, not
// assumed): an ABSOLUTE import (e.g. `from acme_logging.logger import Logger`) that fails to
// resolve within THIS container's own `repoFiles` (no local package tree matches, in this suite's
// case) is checked against the tenant-wide candidate index's declared `pyproject.toml`
// `[project].name` (or legacy `[tool.poetry].name`) fields (`resolveCrossContainerMatch`, matching
// the import's own top-level package segment — everything before the first `.` — verbatim, no
// PyPI-style hyphen/underscore normalization) before falling back to "external, drop". A RELATIVE
// import (`.`/`..`) that fails to resolve locally is a broken local reference, never checked
// cross-container at all — a resolver-specific gate this suite's fixture avoids entirely by using
// only an absolute import. A match resolves `toQualifiedName: null` and a SYNTHETIC `toPath`
// (`${repo}:${branch}:#external-package:${packageName}`) — a `file`-type entity naming the winning
// container + declared package name, NOT a real symbol inside that other container (that
// resolver's own `resolveCrossContainerMatch` doc comment: "this resolver was never handed the
// winning container's own `repoFiles` — only its manifest-derived name-only candidate summary").
// This is the IDENTICAL synthetic-`toPath`/`file`-type-entity shape m18's own header comment
// documents for TypeScript's bare-specifier case — `PythonCrossFileResolver`'s
// `crossContainerToPath` helper produces the exact same `${repo}:${branch}:#external-package:
// <name>` sentinel, confirmed by reading both adapters' own `crossContainerToPath` functions side
// by side, not assumed identical. This suite's assertion matches that real, current behavior
// exactly.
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

import { PythonCrossFileResolver, TreeSitterCodeParser } from "@knowhow/code-analysis";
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

/** No embedding-model dependency — mirrors m14/m18's identical `wordCountTokenizer`. */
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

// Container A: an ABSOLUTE import ("acme_logging.logger") that does not exist anywhere inside its
// own repoFiles — this container has no "acme_logging/" package tree at all, so local absolute-
// import resolution fails (`resolveAbsoluteImport` finds no matching directory) for this import,
// mirroring the resolver's own unit-tested "still drops an unresolved absolute import with no
// matching candidate" baseline before cross-container matching actually finds one here. Only
// container B's pyproject.toml (below) declares the matching top-level package name.
const MAIN_SOURCE = "from acme_logging.logger import Logger\n\n\ndef run():\n    return Logger()\n";

// Container B: no Python at all — a manifest-only container whose sole purpose is declaring the
// package name container A's unresolved absolute import is matched against
// (`TenantCandidateIndexBuilder`'s own algorithm reads ONLY manifest-basename files per container,
// never a full repoFiles read — mirrors m18's own header comment for TypeScript's `package.json`).
// PEP 621's `[project].name` — the modern/standard location `PythonCrossFileResolver.
// extractCandidateName` tries first, before its legacy `[tool.poetry].name` fallback.
const PYPROJECT_MANIFEST_SOURCE = '[project]\nname = "acme_logging"\nversion = "1.0.0"\n';

/** Deterministic, zero-I/O — this suite's property under test is the cross-container
 * candidate-index/resolution pipeline, not embedding-model quality/relevance. Mirrors m18's
 * identical `fakeEmbedder`. */
function fakeEmbedder(): Embedder {
  let seed = 0;
  return {
    embed: async () => Array.from({ length: 384 }, (_, i) => (i + seed++) / 1000),
    dimensions: 384,
    model: "fake-embedder-v1",
  };
}

/** Never a real LLM call — mirrors m18's identical `fakeEnricher`. */
function fakeEnricher(): Enricher {
  return {
    enrichChunk: async (): Promise<ChunkEnrichment> => ({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: async () => [],
    summarizeCluster: async () => {
      throw new Error("m21-e2e: summarizeCluster not exercised by this suite");
    },
    extractEntities: async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] }),
    summarizeCommunity: async () => {
      throw new Error("m21-e2e: summarizeCommunity not exercised by this suite");
    },
  };
}

/** Never actually invoked (this suite never calls `knowhow_search`) — mirrors m18's identical
 * `neverCalledReranker`. */
function neverCalledReranker(): Reranker {
  return {
    scorePairs: async () => {
      throw new Error("m21-e2e: reranker must never be called — this suite never calls knowhow_search");
    },
    model: "unused-reranker",
  };
}

/** Mirrors m18's identical `neverCalledQueryRewriter`. */
function neverCalledQueryRewriter(): QueryRewriter {
  return {
    hypotheticalAnswer: async () => {
      throw new Error("m21-e2e: queryRewriter must never be called — this suite never calls knowhow_search");
    },
  };
}

describe("m21 — cross-container resolution (Python): index two containers -> resolve -> knowhow_related (real Postgres + AGE)", () => {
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

    const provisioned = await provisionTenant.execute({ key: `m21-e2e-tenant-${randomUUID()}`, name: "M21 E2E Tenant" });
    tenantId = provisioned.tenant.id;
    repoA = `acme/consumer-repo-${randomUUID()}`;
    repoB = `acme/logging-repo-${randomUUID()}`;

    const issued = await issueApiKey.execute({ tenantId, accessLevel: "internal", subject: "m21-e2e-agent" });
    rawApiKeyToken = issued.token;

    // --- Real code-analysis pipeline wiring, mirroring apps/server/src/main.ts's own
    // ingest/resolution construction (same as m14/m18). ---
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);
    const graphStore: GraphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);
    const codeParser = new TreeSitterCodeParser();
    await codeParser.preloadLanguage("python");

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

    // --- Seed container A: one Python file with an absolute import no local package tree/
    // pyproject.toml satisfies. Indexed through the PUBLIC, connector-facing DocumentIngest port —
    // never raw SQL (rule-testing rule 8). ---
    await documentIngest.indexDocument({
      tenantId,
      source: SOURCE,
      sourceID: `${repoA}:main:main.py`,
      sourceUrl: null,
      title: null,
      content: MAIN_SOURCE,
      format: "code" as DocumentFormat,
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "python", path: "main.py", repo: repoA, branch: "main" },
      contextDefaults: CONTEXT_DEFAULTS,
    });

    // --- Seed container B: manifest-only — its own pyproject.toml is the only file
    // TenantCandidateIndexBuilder ever reads for a container (never a full repoFiles read). No
    // Python file lives in this container at all; this suite's own header comment explains why
    // that's fine given today's real (synthetic-toPath) cross-container resolution behavior. ---
    await documentIngest.indexDocument({
      tenantId,
      source: SOURCE,
      sourceID: `${repoB}:main:pyproject.toml`,
      sourceUrl: null,
      title: null,
      content: PYPROJECT_MANIFEST_SOURCE,
      format: "code" as DocumentFormat,
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: { language: "toml", path: "pyproject.toml", repo: repoB, branch: "main" },
      contextDefaults: CONTEXT_DEFAULTS,
    });

    // --- Build the REAL tenant-wide cross-container candidate index (Decision 16) — never a
    // hand-built CrossContainerCandidate[] literal, so this suite actually exercises
    // TenantCandidateIndexBuilder's own listCodeContainers/listCodeContainerManifestFiles reads
    // against the two containers just seeded above. No `manifestExtractionRunner` is injected —
    // this suite's manifest is valid `pyproject.toml`, which never reaches the optional `setup.py`
    // fallback path (this resolver's own doc comment). ---
    const crossFileResolver = new PythonCrossFileResolver();
    await crossFileResolver.preload();
    const tenantCandidateIndexBuilder = new TenantCandidateIndexBuilder({
      documentStore,
      crossFileResolvers: [crossFileResolver],
    });
    const crossContainerCandidates = await tenantCandidateIndexBuilder.build(tenantId);

    // --- Phase 2/3's resolution job, called directly on container A only (the same
    // `ResolveCrossFileEdges.execute` the composition root's real `ResolutionScheduler` calls on
    // its own interval, now threaded with the real candidate index instead of `[]`) — mirrors
    // m14/m18's identical "call directly, not through ResolutionScheduler's interval loop" choice
    // (that's a scheduling concern, covered by resolution-scheduler.test.ts's own unit suite; this
    // E2E's job is proving the PIPELINE). Container B has no Python to resolve, so it is never
    // itself the target of a resolution run in this suite. ---
    const resolveCrossFileEdges = new ResolveCrossFileEdges({
      documentStore,
      cursorStore: new PgCodeResolutionCursorStore({ default: pool }, tenantResolver),
      crossFileResolvers: [crossFileResolver],
      graphStore,
      workerRunner: new CodeAnalysisWorkerThreadRunner(),
    });
    await resolveCrossFileEdges.execute(tenantId, repoA, "main", crossContainerCandidates);

    // --- The real read path + real mcp-server transport (same as m14/m18). ---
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
    const client = new Client({ name: "m21-e2e-client", version: "0.0.0" });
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

  it("an absolute import in container A matching container B's pyproject.toml project name surfaces as a calls-related entity via knowhow_related on the calling function", async () => {
    const callerName = `${repoA}:main:main.py#run`;
    // Per this file's own header comment: today's real resolver behavior resolves a
    // cross-container match to a SYNTHETIC `file`-type entity naming the winning container +
    // declared pyproject.toml project name — never a real symbol inside container B (this resolver
    // was never handed container B's own repoFiles, only its manifest-derived name).
    const expectedSyntheticTargetName = `${repoB}:main:#external-package:acme_logging`;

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
