// docs/plans/plan-workstream-6.md Phase 6: multi-query (N = 2) over the real
// PgIndexQuery. A row nearest only to a rewrite vector is returned; a
// confidential / other-tenant neighbour never is; and no tenant transaction
// leaks after a search that has an arm fail.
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
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const DIMS = 384;
// "beta" -> e2, "alpha" -> e0, the HyDE answer ("offaxis") -> 0.8*e0 + 0.6*e1,
// everything else -> e1. Single-arm scores vs the HyDE vector are therefore
// alpha 0.8, gamma 0.6, beta rows 0; a beta-axis rewrite scores beta rows 1.0.
const embedder: Embedder = {
  dimensions: DIMS,
  model: "deterministic-test-embedder",
  embed: async (text) => {
    const v = new Array<number>(DIMS).fill(0);
    const t = text.toLowerCase();
    if (t.includes("offaxis")) {
      v[0] = 0.8;
      v[1] = 0.6;
    } else v[t.includes("beta") ? 2 : t.includes("alpha") ? 0 : 1] = 1;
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

describe("multi-query end to end (plan-workstream-6.md Phase 6)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  let multi: Search;
  let single: Search;
  let failing: Search;
  let failingRetrieval: Search;
  let failSecondSearchCandidates = false;
  let resetArmCalls: () => void = () => {};
  let armCalls: () => number = () => 0;

  const ctx: QueryContext = { tenantId, asOf: "2026-06-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    for (const id of [tenantId, otherTenantId]) {
      await setupClient.query(
        `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'MQ IT Tenant', 'active') ON CONFLICT (id) DO NOTHING`,
        [id, `mq-it-${id}`],
      );
    }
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
    // Wraps the real PgIndexQuery: when armed, the 2nd searchCandidates call
    // (the extra arm) rejects, so the failure is at retrieval, not the embedder.
    let candidateCalls = 0;
    const flakyIndexQuery = new Proxy(indexQuery, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "searchCandidates" || typeof value !== "function") return value;
        return (...args: unknown[]) => {
          candidateCalls++;
          if (failSecondSearchCandidates && candidateCalls === 2) {
            return Promise.reject(new Error("arm retrieval down"));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    resetArmCalls = () => { candidateCalls = 0; };
    armCalls = () => candidateCalls;
    const build = (deps: { multiQueryRewrites?: number; rewrites?: string[]; failRewriteEmbed?: boolean; failRetrieval?: boolean }) =>
      new Search({
        embedder: deps.failRewriteEmbed
          ? { ...embedder, embed: async (t: string) => { if (t.includes("beta")) throw new Error("embed down"); return embedder.embed(t); } }
          : embedder,
        // The HyDE answer embeds off-axis between alpha and gamma; rewrites on the beta axis.
        queryRewriter: { hypotheticalAnswer: async () => ({ answer: "offaxis answer", rewrites: deps.rewrites ?? [] }) },
        indexQuery: deps.failRetrieval ? flakyIndexQuery : indexQuery,
        queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
        rankingPolicy: new RankingPolicy(),
        reranker,
        // Pool of exactly 2 (with limit: 2): single-arm cannot reach the third (beta) row.
        overfetchFactor: 1,
        overfetchFloor: 2,
        ...(deps.multiQueryRewrites ? { multiQueryRewrites: deps.multiQueryRewrites } : {}),
      });
    multi = build({ multiQueryRewrites: 2, rewrites: ["beta paraphrase one", "beta paraphrase two"] });
    single = build({});
    failing = build({ multiQueryRewrites: 1, rewrites: ["beta paraphrase one"], failRewriteEmbed: true });
    failingRetrieval = build({ multiQueryRewrites: 1, rewrites: ["beta paraphrase one"], failRetrieval: true });
    await documentIngest.indexDocument(input(tenantId, "alpha document about the rollout", "internal"));
    await documentIngest.indexDocument(input(tenantId, "gamma document", "internal"));
    await documentIngest.indexDocument(input(tenantId, "beta only reachable by the rewrite", "internal"));
    await documentIngest.indexDocument(input(tenantId, "beta confidential neighbour", "confidential"));
    await documentIngest.indexDocument(input(otherTenantId, "beta other tenant neighbour", "internal"));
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

  it("returns a row nearest only to a rewrite vector, never a confidential or other-tenant neighbour", async () => {
    const withRewrites = await multi.execute("how does the rollout work", ctx, { limit: 2 });
    const without = await single.execute("how does the rollout work", ctx, { limit: 2 });
    const isBeta = (t: string) => t.includes("reachable by the rewrite");
    // Single arm: pool of 2 is alpha (0.8) + gamma (0.6); the beta-only row (0) is cut.
    expect(without.results.some((r) => isBeta(r.content))).toBe(false);
    // Multi-query: the beta-axis rewrite arms score it 1.0, so it wins and tops the page.
    expect(isBeta(withRewrites.results[0]!.content)).toBe(true);
    expect(withRewrites.plan.rowArms?.[0]).toBeGreaterThan(0);
    expect(withRewrites.plan.armWins?.slice(1).some((n) => n > 0)).toBe(true);
    // Confidential / other-tenant beta rows sit on the same axis and would win the rewrite arms if filters leaked.
    for (const r of withRewrites.results) expect(r.content.includes("confidential") || r.content.includes("other tenant")).toBe(false);
  });

  it("an extra arm whose embed fails degrades to the primary and leaves no open tenant transaction", async () => {
    const baseline = { total: pool.totalCount, idle: pool.idleCount };
    const result = await failing.execute("how does the rollout work", ctx, { limit: 10 });
    expect(result.results.length).toBeGreaterThan(0);
    expect(pool.totalCount - baseline.total).toBe(pool.idleCount - baseline.idle);
    expect(pool.totalCount).toBe(pool.idleCount);
  });

  it("an extra arm whose searchCandidates rejects degrades to the primary, siblings return, no leaked connection", async () => {
    const baseline = { total: pool.totalCount, idle: pool.idleCount };
    resetArmCalls();
    failSecondSearchCandidates = true;
    try {
      const result = await failingRetrieval.execute("how does the rollout work", ctx, { limit: 10 });
      expect(armCalls()).toBeGreaterThanOrEqual(2); // the injected rejection was actually reached
      expect(result.results.some((r) => r.content.includes("alpha document"))).toBe(true);
    } finally {
      failSecondSearchCandidates = false;
    }
    expect(pool.totalCount - baseline.total).toBe(pool.idleCount - baseline.idle);
    expect(pool.totalCount).toBe(pool.idleCount);
  });
});
