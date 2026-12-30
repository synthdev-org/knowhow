// docs/plans/plan-memory-reflect.md Phase 1: SynthesizeAnswer's reflect options over the REAL Postgres adapters (PgIndexQuery,
// PgHitSourceLookup, the real ingest path and the real container-policy stamp). Wiring only; the truth table and the leak law are
// unit-covered. A private note of each of two members and an org note go in through the ingest path; a stub AnswerSynthesizer
// records exactly what would reach the model. The owner sees their own private note, another member and a null viewer do not, and
// the wiki's call (no options) never reaches a note at all because the stored stamp stays false.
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
  PgContainerIndexingPolicyStore,
  PgHitSourceLookup,
  PgIndexQuery,
  type DocumentIngest,
  type IndexDocumentInput,
} from "@knowhow/indexing";
import type { Reranker } from "@knowhow/reranking";
import { QueryPlanner, RankingPolicy, RuleBasedClassifier, Search, SynthesizeAnswer, type QueryContext } from "@knowhow/search";
import { PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { buildSearchTuning, loadSearchConfig } from "../config/search.config.js";
import { loadUnverifiedSources } from "../search-result-source-observability.js";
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

const ALICE = "user:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const BOB = "user:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

function doc(tenantId: string, source: string, content: string, visibility: "private" | "org" = "org", ownerSubject: string | null = null): IndexDocumentInput {
  return {
    tenantId,
    source,
    sourceID: `doc-${randomUUID()}`,
    sourceUrl: null,
    title: "fixture",
    content,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00Z",
    metadata: {},
    contextDefaults: { scopes: ["global"], trustTier: 3, sensitivity: "internal" },
    ...(source === "agent-notes" ? { visibility, ownerSubject } : {}),
  };
}

describe("reflect over real Postgres adapters (plan-memory-reflect.md Phase 1)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenantId = randomUUID();
  const shownToModel: string[][] = [];
  let useCase: SynthesizeAnswer;

  const ctx = (viewer: string | null): QueryContext => ({ tenantId, asOf: "2026-06-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false, viewer });
  const reflect = { purpose: "reflect", memoryEligible: true, scope: "memory" } as const;
  const lastShown = (): string[] => shownToModel.at(-1) ?? [];

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    await setupClient.query(
      `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Reflect IT Tenant', 'active') ON CONFLICT (id) DO NOTHING`,
      [tenantId, `reflect-it-${tenantId}`],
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
    const lookup = new PgHitSourceLookup(pools, tenantResolver);
    const search = new Search({
      embedder,
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha" }) },
      indexQuery,
      queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
      rankingPolicy: new RankingPolicy(),
      reranker,
      // Exactly main.ts's wiring: the real origin labels and the real lookup.
      unverifiedSources: { origins: loadUnverifiedSources({}), lookup },
      ...buildSearchTuning(loadSearchConfig()),
    });
    useCase = new SynthesizeAnswer({
      search,
      visibilityLookup: lookup,
      minSources: 1,
      minScore: 0,
      answerSynthesizer: {
        synthesizeAnswer: async (input) => {
          shownToModel.push(input.sources.map((s) => s.content));
          return { status: "answered", answer: "ok", citedKeys: input.sources.map((s) => s.citationKey) };
        },
      },
    });
    await documentIngest.indexDocument(doc(tenantId, "agent-notes", "alpha ALICE-PRIVATE note", "private", ALICE));
    await documentIngest.indexDocument(doc(tenantId, "agent-notes", "alpha BOB-PRIVATE note", "private", BOB));
    await documentIngest.indexDocument(doc(tenantId, "agent-notes", "alpha SHARED org note", "org", ALICE));
    await documentIngest.indexDocument(doc(tenantId, "webhook", "alpha ordinary KB text"));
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

  const has = (marker: string): boolean => lastShown().some((text) => text.includes(marker));

  it("the owner's own private note and the org note reach the model, never the other member's private note", async () => {
    const out = await useCase.execute("alpha", ctx(ALICE), { limit: 10 }, reflect);
    expect(out).toMatchObject({ status: "answered", containsRestricted: true });
    expect(has("ALICE-PRIVATE") && has("SHARED org")).toBe(true);
    expect(has("BOB-PRIVATE")).toBe(false);
    expect(has("ordinary KB")).toBe(false); // scope memory
  });

  it("the other member sees only their own private note and the org note", async () => {
    await useCase.execute("alpha", ctx(BOB), { limit: 10 }, reflect);
    expect(has("BOB-PRIVATE") && has("SHARED org")).toBe(true);
    expect(has("ALICE-PRIVATE")).toBe(false);
  });

  it("a null viewer sees org rows only and containsRestricted is false", async () => {
    const out = await useCase.execute("alpha", ctx(null), { limit: 10 }, reflect);
    expect(out).toMatchObject({ status: "answered", containsRestricted: false });
    expect(lastShown()).toEqual(["alpha SHARED org note"]);
  });

  it("without consent the model is never called and the abstain is reflect_disabled", async () => {
    const before = shownToModel.length;
    const out = await useCase.execute("alpha", ctx(ALICE), { limit: 10 }, { ...reflect, memoryEligible: false });
    expect(out).toEqual({ status: "abstained", reason: "reflect_disabled" });
    expect(shownToModel.length).toBe(before);
  });

  it("the wiki's call (no options) reaches no note: the stored llm_enrichment stamp is still false, and the ordinary KB document is allowed", async () => {
    await useCase.execute("alpha", ctx(null), { limit: 10 });
    expect(lastShown()).toEqual(["alpha ordinary KB text"]);
    const stamps = await setupClient.query<{ source: string; llm_enrichment: boolean }>("SELECT DISTINCT source, llm_enrichment FROM documents WHERE tenant_id = $1 ORDER BY source", [tenantId]);
    expect(stamps.rows).toEqual([{ source: "agent-notes", llm_enrichment: false }, { source: "webhook", llm_enrichment: true }]);
  });
});
