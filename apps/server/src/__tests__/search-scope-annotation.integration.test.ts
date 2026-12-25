// docs/plans/plan-rag-gaps-2026-12.md Phase 1: scope annotation over the real PgIndexQuery. Wiring only (annotation
// values are unit- and law-covered): documents ingested with project:a / project:b scopes round-trip through the
// fact_context.scopes column into scopeMatch, and a corpus holding only project B yields inScopeCount 0 for project A.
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

function input(tenantId: string, content: string, scopes: string[]): IndexDocumentInput {
  return {
    tenantId,
    source: "scope-annotation-it",
    sourceID: `doc-${randomUUID()}`,
    sourceUrl: null,
    title: "fixture",
    content,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00Z",
    metadata: {},
    contextDefaults: { scopes, trustTier: 2, sensitivity: "internal" },
  };
}

describe("scope annotation end to end (plan-rag-gaps-2026-12.md Phase 1)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenantId = randomUUID();
  let search: Search;
  let off: Search;

  const ctx = (scopes: string[]): QueryContext => ({ tenantId, scopes, asOf: "2026-06-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false });

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    await setupClient.query(
      `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Scope IT Tenant', 'active') ON CONFLICT (id) DO NOTHING`,
      [tenantId, `scope-it-${tenantId}`],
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
    const make = (scopeFeaturesEnabled: boolean) =>
      new Search({
        embedder,
        queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha" }) },
        indexQuery,
        queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
        rankingPolicy: new RankingPolicy(),
        reranker,
        ...buildSearchTuning({ ...loadSearchConfig(), scopeFeaturesEnabled }),
      });
    search = make(true);
    off = make(false);
    await documentIngest.indexDocument(input(tenantId, "alpha notes for project b one", ["project:b"]));
    await documentIngest.indexDocument(input(tenantId, "alpha notes for project b two", ["project:b"]));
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

  it("a corpus holding only project B gives inScopeCount 0 and every hit other for a project A caller", async () => {
    const out = await search.execute("alpha", ctx(["project:a"]), { limit: 10 });
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.inScopeCount).toBe(0);
    expect(out.results.every((r) => r.scopeMatch === "other")).toBe(true);
  });

  it("the same corpus is all project for a project B caller, and unannotated with the switch off", async () => {
    const on = await search.execute("alpha", ctx(["project:b"]), { limit: 10 });
    expect(on.inScopeCount).toBe(on.results.length);
    expect(on.results.every((r) => r.scopeMatch === "project")).toBe(true);
    const plain = await off.execute("alpha", ctx(["project:b"]), { limit: 10 });
    expect("inScopeCount" in plain).toBe(false);
    expect(plain.results.map((r) => r.ref)).toEqual(on.results.map((r) => r.ref));
  });
});
