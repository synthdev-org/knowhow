// The TWENTY-SECOND system E2E (docs/plans/plan-container-indexing-policy.md Phase 2): a
// full sync of a container whose indexing policy has llmEnrichment=false reaches the real
// `ChatModel` (InstrumentedChatModel over LmStudioChatModel) ZERO times — asserted twice,
// at the stub LM Studio HTTP server and as zero `llm_usage_log` rows — while the chunks are
// still indexed and `documents` carries the container_key / llm_enrichment=false stamp. A
// second sync after the admin flips the same container's override back on proves the stub
// is reachable (the zero above is the policy, not a broken harness) and re-stamps true.
//
// Entry point: `TriggerFullSync` (connectors/runtime) driving the real `DocumentIngestService`
// with the real `PgContainerIndexingPolicyStore` — the same objects apps/server/src/main.ts
// wires. Fakes only at ports: the Embedder (model quality is not under test, same choice as
// m14) and the Confluence/LM Studio HTTP stubs. Policy is set through the store's admin face
// (the admin HTTP surface lands in Phase 4).
//
// A third test (Phase 5) asks the wiki's real Ask path (wiki Answer -> search SynthesizeAnswer ->
// Search -> PgIndexQuery) over one flagged and one unflagged document with a recording fake
// AnswerSynthesizer: the flagged text must never reach it.
//
// Requires the test Postgres + AGE image: `just test-integration` (POSTGRES_DB=knowhow_test).

import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { metrics, trace } from "@opentelemetry/api";
import { Client, Pool } from "pg";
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
} from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { AnswerSynthesizer } from "@knowhow/enrichment";
import { LlmEnricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgIndexQuery, PgDocumentStore, PgEnrichmentLayerConfigStore } from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { QueryPlanner, RankingPolicy, Search, SynthesizeAnswer } from "@knowhow/search";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";
import { Answer as WikiAnswer } from "@knowhow/wiki";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const CONNECTOR_INSTANCE_KEY = "m22-confluence";
const CONTAINER_KEY = "PRIVATE";
const API_TOKEN = "m22-token";
const wordCountTokenizer = { countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length };

const fakeEmbedder = (): Embedder => ({
  embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000),
  dimensions: 384,
  model: "fake-embedder-v1",
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP port");
  return address.port;
}

describe("M22 container indexing policy — a flagged container's full sync never reaches the ChatModel", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenant = randomUUID();
  let lmRequests = 0;
  let lmServer: Server;
  let confluenceServer: Server;
  let policyStore: PgContainerIndexingPolicyStore;
  let triggerFullSync: TriggerFullSync;
  let documentIngest: DocumentIngestService;
  let wikiAnswer: WikiAnswer;
  const synthesizerPrompts: string[] = [];

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M22 Tenant', 'active') ON CONFLICT (id) DO NOTHING`, [
      tenant,
      `m22-tenant-${tenant}`,
    ]);

    lmServer = createServer((req, res) => {
      lmRequests += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ summary: "s", intent: "i", questions: ["q?"] }) } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      });
    });
    const lmPort = await listen(lmServer);

    confluenceServer = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${API_TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      const results = [
        {
          id: "301",
          type: "page",
          status: "current",
          title: "Secret design",
          space: { key: CONTAINER_KEY },
          version: { number: 1, when: "2026-06-01T10:00:00.000Z" },
          body: { storage: { value: "<p>Proprietary design notes that must never leave this process.</p>" } },
          _links: { webui: `/spaces/${CONTAINER_KEY}/pages/301/Secret` },
        },
      ];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results, size: 1, start: 0, limit: 100, _links: {} }));
    });
    const confluencePort = await listen(confluenceServer);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const chatModel = new InstrumentedChatModel(
      new LmStudioChatModel({ baseUrl: `http://127.0.0.1:${lmPort}/v1`, model: "m22-model" }),
      new RecordUsage(tenantResolver, new PgUsageRecorder({ default: pool }, tenantResolver)),
      trace.getTracer("m22-e2e"),
      metrics.getMeter("m22-e2e"),
    );
    const layerStore = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    policyStore = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);

    const graphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: new LlmEnricher(chatModel),
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore: new PgDocumentStore({ default: pool }, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: policyStore,
    });

    const recordingSynthesizer: AnswerSynthesizer = {
      synthesizeAnswer: async (req) => {
        synthesizerPrompts.push(JSON.stringify(req));
        return { status: "answered", answer: "ok", citedKeys: req.sources.map((src) => src.citationKey) };
      },
    };
    const search = new Search({
      embedder: fakeEmbedder(),
      queryRewriter: { hypotheticalAnswer: async () => { throw new Error("raw strategy only"); } },
      indexQuery: new PgIndexQuery({ default: pool }, tenantResolver, graphStore),
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: { scorePairs: () => { throw new Error("rerank disabled"); }, model: "fake-reranker-v1" },
    });
    wikiAnswer = new WikiAnswer({ answer: new SynthesizeAnswer({ search, answerSynthesizer: recordingSynthesizer, minSources: 1, minScore: 0 }) });

    const confluenceConfig: ConfluenceInstanceConfig = {
      connectorInstance: CONNECTOR_INSTANCE_KEY,
      tenantId: tenant,
      baseUrl: `http://127.0.0.1:${confluencePort}`,
      apiToken: API_TOKEN,
      containers: [{ containerKey: CONTAINER_KEY, mode: "space" }],
    };
    const runtimeConfig: ConnectorInstanceConfig = {
      connectorInstance: CONNECTOR_INSTANCE_KEY,
      tenantId: tenant,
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
    triggerFullSync = new TriggerFullSync({
      connectorRegistry: new Map<string, Connector>([["confluence", new ConfluenceConnector([confluenceConfig])]]),
      syncStateStore: new PgSyncStateStore({ default: pool }, tenantResolver),
      documentIngest,
      tenantResolver,
      instanceSource: new StaticConnectorInstanceSource([runtimeConfig]),
      clock: SYSTEM_CLOCK,
      randomSource: SYSTEM_RANDOM_SOURCE,
    });
  }, 60_000);

  afterAll(async () => {
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, container_indexing_policy, tenant_indexing_default, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
    await teardownStep("lmServer.close", () => new Promise<void>((resolve) => lmServer.close(() => resolve())));
    await teardownStep("confluenceServer.close", () => new Promise<void>((resolve) => confluenceServer.close(() => resolve())));
  });

  const documentRow = async () =>
    (
      await setupClient.query<{ container_key: string | null; llm_enrichment: boolean; chunks: number }>(
        `SELECT d.container_key, d.llm_enrichment, (SELECT count(*)::int FROM chunks c WHERE c.document_id = d.id) AS chunks
         FROM documents d WHERE d.tenant_id = $1 AND d.source = 'confluence'`,
        [tenant],
      )
    ).rows[0];

  it("indexes a policy-off container with zero ChatModel calls and zero llm_usage_log rows", async () => {
    await policyStore.set(tenant, "confluence", CONTAINER_KEY, { llmEnrichment: false });

    await triggerFullSync.execute(tenant, "confluence");

    expect(lmRequests).toBe(0);
    const usage = await setupClient.query<{ n: number }>("SELECT count(*)::int AS n FROM llm_usage_log WHERE tenant_id = $1", [tenant]);
    expect(usage.rows[0]!.n).toBe(0);
    const row = await documentRow();
    expect(row).toMatchObject({ container_key: CONTAINER_KEY, llm_enrichment: false });
    expect(row!.chunks).toBeGreaterThan(0);
  });

  it("calls the ChatModel again, and re-stamps true, once the container's override allows LLM enrichment", async () => {
    await policyStore.set(tenant, "confluence", CONTAINER_KEY, { llmEnrichment: true });

    await triggerFullSync.execute(tenant, "confluence");

    expect(lmRequests).toBeGreaterThan(0);
    expect(await documentRow()).toMatchObject({ container_key: CONTAINER_KEY, llm_enrichment: true });
  });

  it("wiki Ask never sends the flagged document's text to the AnswerSynthesizer, yet answers from the unflagged one", async () => {
    await documentIngest.indexDocument({
      tenantId: tenant,
      source: "manual",
      sourceID: "open-1",
      sourceUrl: null,
      title: "Open notes",
      content: "Public design notes anyone may summarize.",
      format: "markdown",
      assertedAt: "2026-06-01T10:00:00.000Z",
      metadata: {},
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containerKey: "OPEN",
    });
    await policyStore.set(tenant, "confluence", CONTAINER_KEY, { llmEnrichment: false });
    await triggerFullSync.execute(tenant, "confluence");
    expect(await documentRow()).toMatchObject({ llm_enrichment: false });
    const queryContext = { tenantId: tenant, asOf: new Date().toISOString(), accessLevel: "internal" as const, includeSuperseded: false };

    const result = await wikiAnswer.execute("design notes", queryContext);

    expect(result.status).toBe("answered");
    expect(synthesizerPrompts.length).toBeGreaterThan(0);
    for (const prompt of synthesizerPrompts) {
      expect(prompt).not.toContain("Proprietary design notes");
      expect(prompt).toContain("Public design notes");
    }

    synthesizerPrompts.length = 0;
    await setupClient.query("UPDATE documents SET llm_enrichment = false WHERE tenant_id = $1", [tenant]);
    expect(await wikiAnswer.execute("design notes", queryContext)).toEqual({ status: "abstained", reason: "restricted_sources" });
    expect(synthesizerPrompts).toEqual([]);
  });
});
