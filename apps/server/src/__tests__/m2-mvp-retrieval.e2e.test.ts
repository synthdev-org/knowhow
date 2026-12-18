// M2 MVP-retrieval system E2E (docs/plans/plan-phase-4.md "Milestone M2 —
// MVP retrieval live"; the SECOND and, per plan-high-level.md, LAST MVP
// system E2E — docs/rules/rule-testing.md: "E2E tests are fewest... land
// exactly when their public entry point first exists"). Before this phase
// there was no read-path entry point to exercise end-to-end; the real,
// fully-wired `/mcp` HTTP transport is that entry point now.
//
// The end-to-end path this test drives (verbatim from the phase plan):
//   1. Provision a real tenant + issue a real API key through the OWNING
//      modules' public management use cases (tenancy/app's `ProvisionTenant`,
//      identity/app's `IssueApiKey`) — NEVER raw SQL against tenancy/'s or
//      identity/'s internals (rule-testing rule 8). These two use cases exist
//      SPECIFICALLY so this test can seed its fixtures this way (this same
//      phase's "Additive management use cases" deliverable).
//   2. Sync a document into tenant-isolated, prefix-fused, embedded chunks
//      via a real `ConfluenceConnector` against a local stub server (same
//      established pattern as the M1 walking-skeleton E2E).
//   3. Present the issued API key as a real `Authorization: Bearer` header to
//      the REAL, fully-wired `/mcp` transport (`createMcpServer`, the same
//      constructor `apps/server/src/main.ts`'s d.10 calls).
//   4. Call `knowhow_search` and assert results carry `fact_context`.
//   5. Call `knowhow_fetch` on a returned `chunk:` ref and assert it
//      round-trips through `GetRef` -> `IndexQuery.getDetail`.
//
// Real dependencies throughout (no fakes/mocks anywhere in this file):
//   - REAL Postgres 16 + pgvector (docker compose `postgres` service)
//   - REAL `Embedder`/`Tokenizer` (`XenovaEmbedder`/`XenovaTokenCounter`)
//   - REAL `Enricher`+`QueryRewriter` (`LlmEnricher`, backing BOTH freeze-#1
//     per-consumer ports) over a REAL `ChatModel`
//     (`InstrumentedChatModel` wrapping `LmStudioChatModel`) talking to a
//     local stub HTTP server standing in for LM Studio, extended beyond the
//     M1 stub to also answer Layer 5 (HyDE) prompts in their own shape.
//   - REAL `ConfluenceConnector` talking to a local stub HTTP server
//     standing in for the Confluence REST API (no real Confluence credential
//     in this environment).
//   - REAL connectors/runtime/, REAL `DocumentIngestService`.
//   - REAL `IndexQuery` (`PgIndexQuery`), REAL `Search`/`GetRef`/`GetRelated`
//     (`@knowhow/search`), REAL `RankingPolicy`/`QueryPlanner`.
//   - REAL `mcp-server/` HTTP transport (`createMcpServer`) + a REAL MCP
//     client (`@modelcontextprotocol/sdk`) driving it over a real TCP socket.
//   - REAL `identity/`'s `ApiKeyResolver` + `PgApiKeyStore`/`PgApiKeyIssuer`,
//     REAL `tenancy/`'s `PgTenantResolver`/`PgTenantProvisioner`.
//
// PLACEMENT/RUNNER: same judgment call as the M1 E2E (see its own header
// comment) — named `*.e2e.test.ts` (separately greppable/countable against
// "exactly two system E2Es"), rides the same real-Postgres/real-model vitest
// config as the integration suite, and lives under apps/server/ because
// assembling this full cross-module stack needs edges no single package has
// in tools/module-graph.json (apps/server is the one place allowed to import
// more than one package's barrel).
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
// First run also downloads the embedding model + tokenizer checkpoints from
// the Hugging Face hub via @xenova/transformers' cache — expected, not a bug.

import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { metrics, trace } from "@opentelemetry/api";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfluenceConnector, type ConfluenceInstanceConfig } from "@knowhow/connectors-confluence";
import {
  PgSyncStateStore,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  TriggerFullSync,
  type Connector,
  type ConnectorInstanceConfig,
  type ConnectorRegistry,
  type SyncStateStore,
} from "@knowhow/connectors-runtime";
import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import { XenovaReranker, type Reranker } from "@knowhow/reranking";
import { LlmEnricher } from "@knowhow/enrichment";
import {
  ApiKeyResolver,
  IssueApiKey,
  PgApiKeyIssuer,
  PgApiKeyStore,
  type IdentityResolver,
} from "@knowhow/identity";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  type DocumentIngest,
  type GraphStore,
  type IndexQuery,
} from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel, type ChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { createMcpServer } from "@knowhow/mcp-server";
import {
  GetRef,
  GetRelated,
  QueryPlanner,
  RankingPolicy,
  RuleBasedClassifier,
  Search,
} from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import {
  acquireSchemaResetLock,
  dropModuleSchemas,
  releaseSchemaResetLock,
  teardownStep,
} from "./support/schema-reset.js";

// Generous timeout: first invocation downloads/initializes the real ONNX
// embedding model + tokenizer, well beyond the suite's default 30s
// (vitest.integration.config.ts), especially on a cold cache.
const MODEL_WARMUP_TIMEOUT_MS = 180_000;

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const CONNECTOR_INSTANCE_KEY = "e2e-confluence-m2";
const CONTAINER_KEY = "M2SPACE";
const API_TOKEN = "e2e-confluence-token-m2";

const PAGE_RUNBOOK = {
  id: "301",
  title: "Indexing Runbook",
  body: "<p>This page describes how to run the indexing pipeline end to end, in enough detail to fill its own chunk of content for retrieval testing.</p>",
  when: "2026-06-01T10:00:00.000Z",
};

/** Same stand-in shape as the M1 walking-skeleton E2E's own Confluence stub — a minimal `/rest/api/content/search` responder. */
async function startConfluenceStub(
  spaceKey: string,
  pages: readonly { id: string; title: string; body: string; when: string }[],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.headers.authorization !== `Bearer ${API_TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    if (url.pathname !== "/rest/api/content/search") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "not found" }));
      return;
    }

    const results = pages.map((page) => ({
      id: page.id,
      type: "page",
      status: "current",
      title: page.title,
      space: { key: spaceKey },
      version: { number: 1, when: page.when },
      body: { storage: { value: page.body } },
      _links: { webui: `/spaces/${spaceKey}/pages/${page.id}/${encodeURIComponent(page.title)}` },
    }));

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results, size: results.length, start: 0, limit: 100, _links: {} }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the Confluence stub server to bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/**
 * Extends the M1 walking-skeleton E2E's fixed-response LM Studio stand-in to
 * answer BOTH shapes `LlmEnricher` (the single class backing both freeze-#1
 * enrichment/ ports) can request: Layer 1's prefix-fusion
 * `{summary, intent, questions}` (indexing-time) and Layer 5's HyDE
 * `{answer}` (search-time, `QueryRewriter.hypotheticalAnswer`) — this test's
 * `knowhow_search` call is expected to take the "hyde" plan strategy (a
 * natural-language, question-shaped, non-symbol-like query), so unlike M1 the
 * stub must distinguish the two prompts rather than always answering the
 * Layer 1 shape. Distinguished by the literal `{"answer"` marker
 * `buildLayer5Prompt` embeds in its instructions (see
 * packages/enrichment/src/adapters/llm/layer5-hyde.ts) — cheap and exact,
 * since Layer 1's prompt never contains that literal.
 */
async function startLmStudioStub(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      let prompt = "";
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ content?: string }> };
        prompt = parsed.messages?.[0]?.content ?? "";
      } catch {
        prompt = "";
      }

      const isHydePrompt = prompt.includes('{"answer"');
      const content = isHydePrompt
        ? JSON.stringify({
            answer:
              "Running the indexing pipeline end to end involves syncing a source, chunking its documents, and embedding the resulting chunks.",
          })
        : JSON.stringify({
            summary: "A summary of this chunk.",
            intent: "What this chunk is about.",
            questions: ["What does this chunk cover?", "Why does this matter?"],
          });

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 20, completion_tokens: 15 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the LM Studio stub server to bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

describe("M2 MVP retrieval — connector sync -> real /mcp transport, via a resolved Principal", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let lmStudio: { baseUrl: string; close: () => Promise<void> };
  let confluenceStub: { baseUrl: string; close: () => Promise<void> };
  let mcpServer: { server: Server; close: () => Promise<void> };
  let mcpBaseURL: URL;
  let rawApiKeyToken: string;

  beforeAll(async () => {
    // --- Slow, network-bound warmup FIRST (same ordering rationale as the
    // M1 E2E: a `pg.Client` held open and idle for a multi-minute cold-cache
    // model download risks an idle-connection reset). ---
    const embedder: Embedder = new XenovaEmbedder();
    const reranker: Reranker = new XenovaReranker(); // rerankEnabled left unset below -> lazy pipeline never loads
    await embedder.embed("warm up the embedding pipeline");
    expect(embedder.dimensions).toBe(384);
    const tokenCounter = await XenovaTokenCounter.create();

    // --- Now the Postgres connection + real migrations. ---
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // Same defensive reset as every other integration/E2E suite in this repo
    // that calls the real, TRACKED `runMigrations` — see
    // support/schema-reset.ts for the full rationale.
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);

    // --- Step 1: provision a real tenant + issue a real API key through the
    // OWNING modules' public management use cases — never raw SQL against
    // tenancy/'s or identity/'s internals (rule-testing rule 8). ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const issueApiKey = new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });

    const tenantKey = `m2-e2e-tenant-${randomUUID()}`;
    const provisioned = await provisionTenant.execute({ key: tenantKey, name: "M2 E2E Tenant" });
    const tenantA = provisioned.tenant.id;
    expect(provisioned.created).toBe(true);
    expect(provisioned.tenant.status).toBe("active");

    const issued = await issueApiKey.execute({
      tenantId: tenantA,
      accessLevel: "internal",
      subject: "m2-e2e-agent",
    });
    rawApiKeyToken = issued.token;

    // --- Real ChatModel (enrichment/'s single implementation class, backing
    // BOTH the Enricher ingest arm and the QueryRewriter query arm) over the
    // LM Studio stub. ---
    const usageRecorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

    lmStudio = await startLmStudioStub();
    const rawChatModel = new LmStudioChatModel({ baseUrl: lmStudio.baseUrl, model: "m2-e2e-model" });
    // No real OTel SDK is initialized in this harness — @opentelemetry/api's
    // tracer/meter no-op safely with no SDK registered.
    const chatModel: ChatModel = new InstrumentedChatModel(
      rawChatModel,
      recordUsage,
      trace.getTracer("m2-e2e"),
      metrics.getMeter("m2-e2e"),
    );
    const enricher = new LlmEnricher(chatModel);

    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);

    // Layer 4's read arm (this stage) requires an injected GraphStore.
    // Constructed here, ahead of `DocumentIngestService`, since Layer 4's
    // write path (`IndexDocument` -> `GraphStore.upsertEntities`) now needs
    // it injected too — reused below for `PgIndexQuery`'s `neighbors` depth
    // > 1 arm, never constructed a second time. This M2 E2E never exercises
    // depth > 1 traversal or entity extraction (Layer 4 lands in Phase 5,
    // after this E2E's own Phase 4 origin), but a REAL AgeGraphStore is still
    // preferred over a fake here to keep this suite's "no fakes/mocks
    // anywhere in this file" guarantee (this file's own header comment)
    // intact.
    const graphStore: GraphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);

    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker,
      enricher,
      embedder,
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
    });

    // --- Step 2: sync a document via a real Confluence connector (same
    // established pattern as the M1 E2E). ---
    confluenceStub = await startConfluenceStub(CONTAINER_KEY, [PAGE_RUNBOOK]);

    const confluenceInstanceConfig: ConfluenceInstanceConfig = {
      connectorInstance: CONNECTOR_INSTANCE_KEY,
      tenantId: tenantA,
      baseUrl: confluenceStub.baseUrl,
      apiToken: API_TOKEN,
      containers: [{ containerKey: CONTAINER_KEY, mode: "space" }],
    };
    const confluenceConnector = new ConfluenceConnector([confluenceInstanceConfig]);
    const connectorRegistry: ConnectorRegistry = new Map<string, Connector>([["confluence", confluenceConnector]]);
    const syncStateStore: SyncStateStore = new PgSyncStateStore({ default: pool }, tenantResolver);

    const runtimeInstanceConfig: ConnectorInstanceConfig = {
      connectorInstance: CONNECTOR_INSTANCE_KEY,
      tenantId: tenantA,
      source: "confluence",
      defaultContextDefaults: { scopes: [], trustTier: 2, sensitivity: "internal" },
      containers: [
        {
          containerKey: CONTAINER_KEY,
          syncIntervalMs: 900_000,
          sweepIntervalMs: 86_400_000,
          backfillMaxPagesPerHour: 60,
          contextDefaultsOverride: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        },
      ],
    };

    const triggerFullSync = new TriggerFullSync({
      connectorRegistry,
      syncStateStore,
      documentIngest,
      tenantResolver,
      instanceSource: new StaticConnectorInstanceSource([runtimeInstanceConfig]),
      clock: SYSTEM_CLOCK,
      randomSource: SYSTEM_RANDOM_SOURCE,
    });

    await triggerFullSync.execute(tenantA, "confluence");

    // --- Step 3/4/5 setup: the REAL read path + REAL mcp-server transport
    // (the same objects apps/server/src/main.ts's d.9-d.10 wire), constructed
    // here directly so this test can drive the real /mcp HTTP socket (same
    // pattern the M1 E2E already established for the write path). `graphStore`
    // was already constructed above, ahead of `documentIngest` — reused here,
    // not re-constructed. ---
    const indexQuery: IndexQuery = new PgIndexQuery({ default: pool }, tenantResolver, graphStore);
    const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
    const rankingPolicy = new RankingPolicy();

    const searchUseCase = new Search({
      embedder,
      queryRewriter: enricher,
      indexQuery,
      queryPlanner,
      rankingPolicy,
      reranker,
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
  }, MODEL_WARMUP_TIMEOUT_MS);

  afterAll(async () => {
    // Each step is independently guarded (support/schema-reset.ts's
    // `teardownStep`) — a `beforeAll` failure that left one of these
    // handles unassigned must not abort the table drops every OTHER suite
    // on this shared Postgres instance depends on. See that helper's doc
    // comment.
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await teardownStep("lmStudio.close", () => lmStudio.close());
    await teardownStep("confluenceStub.close", () => confluenceStub.close());

    // Restores the "database ends empty" invariant every integration/E2E
    // suite in this repo relies on (see support/schema-reset.ts).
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

  it(
    "rejects an /mcp request with no credential before any query runs (auth folds into this one E2E — no separate auth E2E)",
    async () => {
      const response = await fetch(mcpBaseURL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(response.status).toBe(401);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "knowhow_search over the real /mcp transport, entering through the resolved Principal, returns results with fact_context attached",
    async () => {
      const client = new Client({ name: "m2-e2e-client", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(mcpBaseURL, {
        requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } },
      });

      await client.connect(transport);
      try {
        const result = await client.callTool({
          name: "knowhow_search",
          arguments: { query: "How do I run the indexing pipeline end to end?" },
        });

        expect(result.isError).not.toBe(true);
        const textBlock = (result.content as Array<{ type: string; text?: string }>).find(
          (block) => block.type === "text",
        );
        expect(textBlock?.text).toBeDefined();

        const parsed = JSON.parse(textBlock!.text!) as {
          results: Array<{
            ref: string;
            content: string;
            fact_context: { sensitivity: string; trust_tier: number } | null;
          }>;
        };

        expect(parsed.results.length).toBeGreaterThan(0);
        const [firstResult] = parsed.results;
        expect(firstResult).toBeDefined();
        expect(firstResult!.ref).toMatch(/^chunk:/);
        // Every result carries fact_context — no tool returns bare content
        // (spec-mcp-server.md design principle 3). This chunk has a real
        // fact_context row (Layer 1 populated it from ContextDefaults), so it
        // is a real object here, not the "no fact-context row" null case.
        expect(firstResult!.fact_context).not.toBeNull();
        expect(firstResult!.fact_context?.sensitivity).toBe("internal");
        expect(firstResult!.fact_context?.trust_tier).toBe(2);

        // --- Step 5: knowhow_fetch on a returned ref round-trips through
        // GetRef -> IndexQuery.getDetail. ---
        const fetchResult = await client.callTool({ name: "knowhow_fetch", arguments: { ref: firstResult!.ref } });

        expect(fetchResult.isError).not.toBe(true);
        const fetchTextBlock = (fetchResult.content as Array<{ type: string; text?: string }>).find(
          (block) => block.type === "text",
        );
        expect(fetchTextBlock?.text).toBeDefined();

        const fetchedDetail = JSON.parse(fetchTextBlock!.text!) as {
          ref: string;
          content: string;
          fact_context: { sensitivity: string } | null;
        };
        expect(fetchedDetail.ref).toBe(firstResult!.ref);
        expect(fetchedDetail.content).toBe(firstResult!.content);
        expect(fetchedDetail.fact_context?.sensitivity).toBe("internal");
      } finally {
        await client.close();
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "knowhow_fetch on an unknown chunk ref returns a structured NOT_FOUND, never leaking existence",
    async () => {
      const client = new Client({ name: "m2-e2e-client-notfound", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(mcpBaseURL, {
        requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } },
      });

      await client.connect(transport);
      try {
        const result = await client.callTool({ name: "knowhow_fetch", arguments: { ref: `chunk:${randomUUID()}` } });

        expect(result.isError).toBe(true);
        const textBlock = (result.content as Array<{ type: string; text?: string }>).find(
          (block) => block.type === "text",
        );
        const parsed = JSON.parse(textBlock!.text!) as { error_code: string };
        expect(parsed.error_code).toBe("NOT_FOUND");
      } finally {
        await client.close();
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});
