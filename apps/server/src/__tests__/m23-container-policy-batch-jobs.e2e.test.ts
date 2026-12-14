// The TWENTY-THIRD system E2E (docs/plans/plan-container-indexing-policy.md Phase 3 acceptance,
// closed 2026-11-25): after a full ingest of a policy-OFF `code` container and an unflagged
// sibling `code` container in one tenant, plus RAPTOR, community detection, reconciliation and
// the wiki Ask, the real ChatModel stack (InstrumentedChatModel -> LmStudioChatModel -> a stub
// LM Studio HTTP server that records every request body) has been sent ZERO prompts that contain
// any flagged-container text. Substrings, not call counts: every distinctive marker in the
// flagged repo's file contents (comments, identifiers the AST turns into graph entities) is
// asserted absent from every recorded prompt, while the sibling's markers are asserted present
// at every call site (a non-vacuity guard: each batch job really ran and really called the model).
//
// Entry points: `DocumentIngest.indexDocument` (the public connector-facing port, same as m14),
// and the SAME use cases apps/server/src/main.ts schedules — `BuildRaptorTree`, `DetectCommunities`,
// `ReconciliationSweep`, wiki `Answer` — constructed with real stores. Fakes only at ports: the
// Embedder (constant vector, so every chunk is a conflict candidate of every other) and the
// RAPTOR `ClusterEngine` (one cluster of everything it is given). The stub LM Studio replies with
// one superset JSON every enricher parser accepts.
//
// Requires the test Postgres + AGE image: `just test-integration` (POSTGRES_DB=knowhow_test).

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { metrics, trace } from "@opentelemetry/api";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TreeSitterCodeParser } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import { LlmEnricher } from "@knowhow/enrichment";
import {
  AgeGraphStore,
  BuildRaptorTree,
  DefaultChunker,
  DetectCommunities,
  DocumentIngestService,
  PgCommunityStore,
  PgContainerIndexingPolicyStore,
  PgDocumentStore,
  PgIndexQuery,
  PgRaptorStore,
  PgReconciliationSource,
  type ClusterEngine,
  type DocumentFormat,
} from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { ReconciliationSweep } from "@knowhow/reconciliation";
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

const FLAGGED_REPO = "flagged-repo";
const OPEN_REPO = "open-repo";
const wordCountTokenizer = { countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length };

// Distinctive substrings: comment text and identifiers (the AST path turns identifiers into
// graph entities, which is what the community filter must keep out of prompts).
const FLAGGED_MARKERS = ["FLAGGEDCOMMENTALPHA", "FLAGGEDCOMMENTBETA", "zqFlaggedPricingHelper", "zqFlaggedQuoteRunner", "zqFlaggedAuditTrail"];
const OPEN_MARKERS = ["OPENCOMMENTALPHA", "OPENCOMMENTBETA", "zqOpenGreetingHelper", "zqOpenGreetingRunner", "zqOpenFarewellHelper"];

const FILES: Array<{ repo: string; path: string; content: string }> = [
  {
    repo: FLAGGED_REPO,
    path: "src/pricing.ts",
    content: `// FLAGGEDCOMMENTALPHA proprietary pricing algorithm\nexport function zqFlaggedPricingHelper() {\n  return 7;\n}\nexport function zqFlaggedQuoteRunner() {\n  return zqFlaggedPricingHelper();\n}\n`,
  },
  { repo: FLAGGED_REPO, path: "src/audit.ts", content: `// FLAGGEDCOMMENTBETA proprietary audit rules\nexport function zqFlaggedAuditTrail() {\n  return 9;\n}\n` },
  {
    repo: OPEN_REPO,
    path: "src/greeting.ts",
    content: `// OPENCOMMENTALPHA public greeting helper\nexport function zqOpenGreetingHelper() {\n  return 1;\n}\nexport function zqOpenGreetingRunner() {\n  return zqOpenGreetingHelper();\n}\n`,
  },
  { repo: OPEN_REPO, path: "src/farewell.ts", content: `// OPENCOMMENTBETA public farewell helper\nexport function zqOpenFarewellHelper() {\n  return 2;\n}\n` },
];

// Every chunk embeds identically, so every chunk is every other chunk's nearest neighbour.
const constantEmbedder: Embedder = { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" };
const oneClusterEngine: ClusterEngine = { cluster: async (vectors) => (vectors.length === 0 ? [] : [vectors.map((_, i) => i)]) };

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP port");
  return address.port;
}

describe("M23 container indexing policy — batch jobs and wiki Ask never send a flagged code container's text to the ChatModel", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenant = randomUUID();
  const lmBodies: string[] = [];
  let lmServer: Server;

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M23 Tenant', 'active') ON CONFLICT (id) DO NOTHING`, [tenant, `m23-tenant-${tenant}`]);

    lmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        lmBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "s",
                    intent: "i",
                    questions: ["q?"],
                    propositions: [],
                    entities: [],
                    relationships: [],
                    disposition: "unresolved",
                    reasoning: "r",
                    page: "p",
                    status: "abstained",
                    reason: "stub",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      });
    });
    const lmPort = await listen(lmServer);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const chatModel = new InstrumentedChatModel(
      new LmStudioChatModel({ baseUrl: `http://127.0.0.1:${lmPort}/v1`, model: "m23-model" }),
      new RecordUsage(tenantResolver, new PgUsageRecorder({ default: pool }, tenantResolver)),
      trace.getTracer("m23-e2e"),
      metrics.getMeter("m23-e2e"),
    );
    const enricher = new LlmEnricher(chatModel);
    const pools = { default: pool };
    const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver);
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const codeParser = new TreeSitterCodeParser();
    await codeParser.preloadLanguage("typescript");
    const ingest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher,
      embedder: constantEmbedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: policyStore,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 5_000_000 },
    });

    await policyStore.set(tenant, "code", FLAGGED_REPO, { llmEnrichment: false });
    for (const file of FILES) {
      await ingest.indexDocument({
        tenantId: tenant,
        source: "code",
        sourceID: `${file.repo}:main:${file.path}`,
        sourceUrl: null,
        title: null,
        content: file.content,
        format: "code" as DocumentFormat,
        assertedAt: "2026-01-01T00:00:00Z",
        metadata: { language: "typescript", path: file.path, repo: file.repo, branch: "main" },
        contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containerKey: file.repo,
      });
    }

    // The batch jobs, exactly as apps/server/src/main.ts constructs them, over real stores.
    await new BuildRaptorTree({ raptorStore: new PgRaptorStore(pools, tenantResolver), clusterEngine: oneClusterEngine, enricher, embedder: constantEmbedder }).execute(tenant);
    await new DetectCommunities({ graphStore, communityStore: new PgCommunityStore(pools, tenantResolver), enricher, embedder: constantEmbedder }).execute(tenant);
    await new ReconciliationSweep({
      reconciliationSource: new PgReconciliationSource(pools, tenantResolver),
      conflictJudge: enricher,
      tenantResolver,
      maxJudgmentsPerRun: 50,
      preFilterThreshold: 0,
      findCandidatesLimit: 20,
      listFactIdsPageSize: 100,
    }).execute(tenant);

    const search = new Search({
      embedder: constantEmbedder,
      queryRewriter: { hypotheticalAnswer: async () => { throw new Error("raw strategy only"); } },
      indexQuery: new PgIndexQuery(pools, tenantResolver, graphStore),
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: { scorePairs: () => { throw new Error("rerank disabled"); }, model: "fake-reranker-v1" },
    });
    await new WikiAnswer({ answer: new SynthesizeAnswer({ search, answerSynthesizer: enricher, minSources: 1, minScore: 0 }) }).execute("zqOpenGreetingHelper", {
      tenantId: tenant,
      asOf: new Date().toISOString(),
      accessLevel: "internal",
      includeSuperseded: false,
    });
  }, 120_000);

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
  });

  it("indexed the flagged repo (stamped off, with chunks and AST entities) so the exclusions below are not vacuous", async () => {
    const docs = await setupClient.query<{ container_key: string; llm_enrichment: boolean; chunks: number }>(
      `SELECT d.container_key, d.llm_enrichment, (SELECT count(*)::int FROM chunks c WHERE c.document_id = d.id) AS chunks FROM documents d WHERE d.tenant_id = $1`,
      [tenant],
    );
    expect(docs.rows.filter((r) => r.container_key === FLAGGED_REPO && !r.llm_enrichment && r.chunks > 0)).toHaveLength(2);
    expect(docs.rows.filter((r) => r.container_key === OPEN_REPO && r.llm_enrichment && r.chunks > 0)).toHaveLength(2);
    const entities = await setupClient.query<{ name: string }>("SELECT name FROM entities WHERE tenant_id = $1", [tenant]);
    expect(entities.rows.some((r) => r.name.includes("zqFlaggedPricingHelper"))).toBe(true);
  });

  it("ran every LLM consumer for the unflagged sibling (each batch job, the judge and the wiki Ask really called the model)", async () => {
    const sites = await setupClient.query<{ call_site: string }>("SELECT DISTINCT call_site FROM llm_usage_log WHERE tenant_id = $1", [tenant]);
    const seen = sites.rows.map((r) => r.call_site);
    for (const site of ["layer1_prefix_fusion", "layer3_raptor_summary", "layer4_community_summary", "reconciliation_conflict_judgment", "search_answer_synthesis"]) {
      expect(seen).toContain(site);
    }
    expect(lmBodies.some((b) => OPEN_MARKERS.some((m) => b.includes(m)))).toBe(true);
  });

  it.each(FLAGGED_MARKERS)("no prompt sent to the ChatModel contains %s", (marker) => {
    expect(lmBodies.filter((b) => b.includes(marker))).toEqual([]);
  });
});
