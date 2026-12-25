// docs/plans/plan-rag-gaps-2026-12.md Phase 2: strict scope_mode over the real PgIndexQuery (one suite, one seeded corpus):
// recall beyond the overfetch pool on the dense, hybrid and multi-query paths (INV-S5), hostile scope strings against the real
// bound predicate, and a two-tenant check. Predicate semantics are unit- and law-covered; this proves the SQL runs.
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
    source: "strict-scope-it",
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


describe("strict scope_mode end to end (plan-rag-gaps-2026-12.md Phase 2)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  let dense: Search;
  let hybrid: Search;
  let multi: Search;

  const ctx = (scopes: string[], strict = true): QueryContext => ({
    tenantId, scopes, ...(strict ? { scopeMode: "strict" as const } : {}), asOf: "2026-06-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false,
  });
  const QUERY = "how does the alpha rollout work";
  const contents = (out: { results: Array<{ content: string }> }) => out.results.map((r) => /(mine|glob|free|other|evil)\d*/.exec(r.content)![0]).sort();

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    for (const id of [tenantId, otherTenantId]) {
      await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Strict IT Tenant', 'active') ON CONFLICT (id) DO NOTHING`, [id, `strict-it-${id}`]);
    }
    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(new EmbeddingTokenizer({ countTokens: (t: string) => t.split(/\s+/).length })),
      enricher, embedder, tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });
    const make = (hybridRetrieval: boolean, multiQuery: boolean) =>
      new Search({
        embedder,
        queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha rollout", rewrites: multiQuery ? ["alpha rollout work two", "alpha rollout work three"] : [] }) },
        indexQuery: new PgIndexQuery(pools, tenantResolver, graphStore, true, { hybridRetrieval }),
        queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
        rankingPolicy: new RankingPolicy(),
        reranker,
        ...buildSearchTuning({ ...loadSearchConfig(), scopeFeaturesEnabled: true }),
        // Pool of 4 (after the tuning spread, which sets its own): the 7 other-project documents alone outnumber it.
        overfetchFactor: 1, overfetchFloor: 4, overfetchCap: 4,
        ...(multiQuery ? { multiQueryRewrites: 2 } : {}),
      });
    dense = make(false, false);
    hybrid = make(true, false);
    multi = make(false, true);
    const seed = (tenant: string, name: string, scopes: string[]) => documentIngest.indexDocument(input(tenant, `alpha rollout work notes ${name}`, scopes));
    for (let i = 0; i < 7; i++) await seed(tenantId, `other${i}`, ["project:b"]);
    await seed(tenantId, "mine1", ["project:a"]);
    await seed(tenantId, "mine2", ["project:a", "group:g"]);
    await seed(tenantId, "glob", ["global"]);
    await seed(tenantId, "free", []);
    await seed(tenantId, "evil", ["x' OR '1'='1", "project:a%"]);
    await seed(otherTenantId, "other99", ["global"]);
  }, 180_000);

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

  it.each([["dense"], ["hybrid"], ["multi-query"]] as const)("%s: returns exactly the qualifying hits although other-project hits outnumber the pool", async (path) => {
    const search = { dense, hybrid, "multi-query": multi }[path];
    const out = await search.execute(QUERY, ctx(["project:a"]), { limit: 10 });
    expect(contents(out)).toEqual(["free", "glob", "mine1", "mine2"]);
    expect(out.results.every((r) => r.scopeMatch !== "other")).toBe(true);
    expect(out.nextCursor).toBeUndefined();
  });

  it("non-strict over the same corpus still fills the pool with other-project hits (the filter is opt-in)", async () => {
    const out = await dense.execute(QUERY, ctx(["project:a"], false), { limit: 10 });
    expect(out.results.length).toBe(4);
    expect(out.results.some((r) => r.scopeMatch === "other")).toBe(true);
  });

  it("binds hostile scope strings as data: quotes, wildcards, backslashes and a 100-character tag match nothing extra", async () => {
    const hostile = ["x' OR '1'='1", "project:%", "\\", "project:" + "a".repeat(92)];
    const out = await dense.execute(QUERY, ctx(hostile), { limit: 10 });
    // `%` is not a wildcard and a quote tag is not a project/group tag: only the global and untagged documents qualify.
    expect(contents(out)).toEqual(["free", "glob"]);
  });

  it("never returns another tenant's document, even a global one", async () => {
    const out = await dense.execute(QUERY, ctx(["project:a"]), { limit: 20 });
    expect(contents(out)).not.toContain("other99");
  });
});
