// docs/plans/plan-workstream-4.md Phase 3a, T10 (demoted from an E2E to this
// integration test: wiring only). Real Postgres; a deterministic embedder, a
// hand-rolled Enricher and an inlined stub ClusterEngine stand in for the
// model-bound parts. Drives scheduler -> job-visibility wrapper ->
// BuildRaptorTree, then Search -> GetRef with the summary source type on.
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
  BuildRaptorTree,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  PgRaptorStore,
  RaptorScheduler,
  type ClusterEngine,
  type DocumentIngest,
  type IndexDocumentInput,
} from "@knowhow/indexing";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, NOT_FOUND, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search, type QueryContext } from "@knowhow/search";
import { PgTenantResolver } from "@knowhow/tenancy";

import { createRaptorJobVisibility } from "../jobs/raptor-job-visibility.js";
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

// One non-empty cluster holding every input vector.
const clusterEngine: ClusterEngine = {
  cluster: async (vectors) => (vectors.length === 0 ? [] : [vectors.map((_, i) => i)]),
};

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

describe("RAPTOR summaries are searchable and fetchable end to end (plan-workstream-4.md 3a)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenantId = randomUUID();
  let search: Search;
  let getRef: GetRef;
  let documentIngest: DocumentIngest;
  let scheduler: RaptorScheduler;
  const logged: string[] = [];

  const ctx = (accessLevel: QueryContext["accessLevel"]): QueryContext => ({
    tenantId,
    asOf: "2026-06-01T00:00:00Z",
    accessLevel,
    includeSuperseded: false,
  });

  let summaryRef: { type: string; id: string } | undefined;

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    await setupClient.query(
      `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Raptor IT Tenant', 'active') ON CONFLICT (id) DO NOTHING`,
      [tenantId, `raptor-it-${tenantId}`],
    );

    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(new EmbeddingTokenizer({ countTokens: (t: string) => t.split(/\s+/).length })),
      enricher,
      embedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });
    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);

    search = new Search({
      embedder,
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha" }) },
      indexQuery,
      queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
      rankingPolicy: new RankingPolicy(),
      reranker,
      sourceTypes: ["chunk", "proposition", "summary"],
    });
    getRef = new GetRef({ indexQuery });

    // Seed: one internal and one confidential member, so the summary is
    // 'confidential' (max member sensitivity).
    await documentIngest.indexDocument(input(tenantId, "alpha rollout notes for the platform team", "internal"));
    await documentIngest.indexDocument(input(tenantId, "alpha incident postmortem, restricted audience", "confidential"));

    const visibility = createRaptorJobVisibility({
      info: (m) => logged.push(m),
      warn: (m) => logged.push(m),
      error: (m) => logged.push(m),
    });
    const buildRaptorTree = new BuildRaptorTree({
      raptorStore: new PgRaptorStore(pools, tenantResolver),
      clusterEngine,
      enricher,
      embedder,
      onClusterFailure: visibility.onClusterFailure,
    });
    scheduler = new RaptorScheduler({
      intervalMs: 3_600_000,
      tenantIds: [tenantId],
      buildRaptorTree: visibility.wrap(buildRaptorTree),
      onTenantError: visibility.onTenantError,
      scheduleTick: () => ({ cancel: () => {} }),
    });
    await scheduler.tick();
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

  it("the job ran through the wrapper and logged a run line with a created summary", () => {
    expect(logged.some((l) => l.includes("raptor-job: run") && l.includes("summariesCreated=1"))).toBe(true);
  });

  it("a summary is in page 1 of a search that requests the summary source type", async () => {
    const result = await search.execute("alpha", ctx("confidential"), { limit: 10 });
    const hit = result.results.find((r) => r.ref.type === "summary");
    expect(hit).toBeDefined();
    summaryRef = hit!.ref;
  });

  it("the summary is fetchable by its ref", async () => {
    const detail = await getRef.execute(`summary:${summaryRef!.id}`, ctx("confidential"));
    expect(detail).not.toBe(NOT_FOUND);
    expect((detail as { ref: { type: string } }).ref.type).toBe("summary");
  });

  it("a more-sensitive member hides the summary from a lower-level caller", async () => {
    const internal = await search.execute("alpha", ctx("internal"), { limit: 10 });
    expect(internal.results.some((r) => r.ref.type === "summary")).toBe(false);
    expect(await getRef.execute(`summary:${summaryRef!.id}`, ctx("internal"))).toBe(NOT_FOUND);
  });
});
