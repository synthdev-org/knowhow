// docs/plans/plan-workstream-6.md Phase 3: Search built with adaptiveRouting
// over the real PgIndexQuery (construction copied from the RAPTOR suite so a
// routing test is not coupled to RAPTOR seeding). Wiring only: a lookup query
// returns the same top ref as the routing-off Search, its page-1 cursor
// continues, and the wiki-admin-cli-style construction (routing on) works.
//
// Requires the dedicated test Postgres (rule-testing rule 10; guarded by
// tools/assert-safe-test-postgres.ts via vitest.integration.config.ts).

import { randomUUID } from "node:crypto";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  type DocumentIngest,
  type IndexDocumentInput,
} from "@knowhow/indexing";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, NOT_FOUND, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search, type QueryContext } from "@knowhow/search";
import { PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { buildSearchTuning, loadSearchConfig } from "../config/search.config.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const DIMS = 384;
// Everything mentioning "alpha" embeds to e0, everything else to e1: the
// query, the chunks and the summary text all land on the same axis.
const embedder: Embedder = {
  dimensions: DIMS,
  model: "deterministic-test-embedder",
  embed: async (text) => {
    const v = new Array<number>(DIMS).fill(0);
    v[text.toLowerCase().includes("alpha") ? 0 : 1] = 1;
    return v;
  },
};

const enricher: Enricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: ["q?"] }),
  extractPropositions: async () => [],
  summarizeCluster: async () => "alpha cluster summary",
  extractEntities: async () => ({ entities: [], links: [] }),
  summarizeCommunity: async () => "community",
} as unknown as Enricher;

const reranker: Reranker = {
  scorePairs: async (_q: string, candidates: unknown[]) => candidates.map(() => 0.5),
  model: "stub-reranker",
} as unknown as Reranker;

function input(tenantId: string, content: string, sensitivity: "internal" | "confidential"): IndexDocumentInput {
  return {
    tenantId,
    source: "raptor-it",
    sourceID: `doc-${randomUUID()}`,
    sourceUrl: null,
    title: "fixture",
    content,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00Z",
    metadata: {},
    contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity },
  };
}

describe("adaptive routing end to end (plan-workstream-6.md Phase 3)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenantId = randomUUID();
  let routed: Search;
  let plain: Search;
  let cliStyle: Search;
  let rewriterCalls = 0;

  const ctx: QueryContext = { tenantId, asOf: "2026-06-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    await setupClient.query(
      `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Routing IT Tenant', 'active') ON CONFLICT (id) DO NOTHING`,
      [tenantId, `routing-it-${tenantId}`],
    );
    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(new EmbeddingTokenizer({ countTokens: (t: string) => t.split(/\s+/).length })),
      enricher,
      embedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });
    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const make = (adaptiveRouting: boolean) =>
      new Search({
        embedder,
        queryRewriter: {
          hypotheticalAnswer: async () => {
            rewriterCalls++;
            return { answer: "alpha" };
          },
        },
        indexQuery,
        queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
        rankingPolicy: new RankingPolicy(),
        reranker,
        ...(adaptiveRouting ? { adaptiveRouting: true } : {}),
      });
    routed = make(true);
    plain = make(false);
    // The construction wiki-admin-cli.ts's buildRunConfluenceExport uses:
    // config-derived tuning from buildSearchTuning, routing switched on.
    cliStyle = new Search({
      embedder,
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha" }) },
      indexQuery,
      queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
      rankingPolicy: new RankingPolicy(),
      ...buildSearchTuning({ ...loadSearchConfig(), adaptiveRouting: true }),
      reranker,
    });
    for (let i = 0; i < 5; i++) {
      await documentIngest.indexDocument(input(tenantId, `alpha rollout notes number ${i}`, "internal"));
    }
  }, 120_000);

  afterAll(async () => {
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  it("a short lookup query returns the same top ref as the routing-off Search, without a rewriter call", async () => {
    const before = rewriterCalls;
    const a = await routed.execute("alpha", ctx, { limit: 10 });
    expect(rewriterCalls).toBe(before);
    const b = await plain.execute("alpha", ctx, { limit: 10 });
    expect(a.results.length).toBeGreaterThan(0);
    expect(a.results[0]?.ref).toEqual(b.results[0]?.ref);
    expect(a.plan.route).toBe("lookup");
  });

  it("the page-1 cursor continues on page 2 for a Search built via buildSearchTuning (wiki-admin-cli construction, routing on)", async () => {
    const p1 = await cliStyle.execute("alpha", ctx, { limit: 2 });
    expect(p1.plan.route).toBe("lookup");
    expect(p1.nextCursor).toBeDefined();
    const p2 = await cliStyle.execute("alpha", ctx, { limit: 2, cursor: p1.nextCursor });
    expect(p2.results.length).toBeGreaterThan(0);
    expect(p2.results.some((r) => p1.results.some((x) => x.ref.id === r.ref.id))).toBe(false);
  });
});
