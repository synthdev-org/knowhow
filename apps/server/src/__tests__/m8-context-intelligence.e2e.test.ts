// M8 context-intelligence system E2E (docs/plans/plan-context-intelligence.md
// WP6 — "E2E scenario"; mirrors m6-connector-health.e2e.test.ts's own
// real-Postgres, ephemeral-port boot pattern, per this plan's own §0
// reference-implementation instruction). Exercises WP1-WP5's four
// capabilities together, through the REAL `/mcp` transport (the same
// `createMcpServer` constructor m2-mvp-retrieval.e2e.test.ts drives), over a
// REAL Postgres corpus seeded through indexing/'s public, connector-facing
// `DocumentIngest` port (`DocumentIngestService` — never raw SQL, rule-testing
// rule 8):
//
//   1. Staleness decay (WP2): an undated fact asserted recently outranks an
//      otherwise-identical undated fact asserted long ago.
//   2. Annual recurring windows (D1/WP3): a "every December" fact is excluded
//      from a July query and present in a December query, in any anchor year.
//   3. `components[]` axis (D2/WP4): an explicit caller `components` context
//      ranks the matching-component fact above the mismatched one.
//   4. Query-context inference (D3/WP5), flag ON: a history-shaped query with
//      `include_expired` OMITTED infers the past-only `historical` widening,
//      admitting out-of-season/past-expired facts (with their context
//      annotations surfaced) while a not-yet-effective (future-dated) fact
//      stays excluded (Assumption A8.1's past-only bound) — and a paginated
//      continuation of that same query carries the widening across pages
//      without re-inferring (Assumption A8.3/A8.4).
//
// Real dependencies throughout, with ONE deliberate seam at the Enricher/
// QueryRewriter port boundary (architecture rule 3 — "fakes/mocks only at
// ports"; rule-testing rule 4): `FakeContextEnrichment` stands in for a real
// LLM provider the same way tools/golden-set-search-eval.ts's
// `NoLlmEnrichment` does (see that file's own header comment for the
// precedent) — but, unlike that harness, this suite needs deterministic
// `recurrence`/`components`/inferred-`historical` extraction output (LLM-only
// fields per this plan's ground truth row 6), so instead of failing every
// call it returns canned, content-keyed responses. This is legitimate
// "faking at the port" per rule 4 (QueryRewriter/Enricher are cross-module
// ports), not a shortcut around the code actually under test — every layer
// downstream of the port (chunk->proposition cascade, hard filters, ranking
// weights, cursor widening, the wire boundary) is the real production class.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import { XenovaReranker, type Reranker } from "@knowhow/reranking";
import type {
  ChunkEnrichment,
  EntityExtraction,
  Enricher,
  ExtractedContext,
  ExtractedProposition,
  HypotheticalAnswerResult,
  QueryRewriter,
} from "@knowhow/enrichment";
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
  type ContextDefaults,
  type DocumentFormat,
  type DocumentIngest,
  type GraphStore,
  type IndexQuery,
} from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import {
  acquireSchemaResetLock,
  dropModuleSchemas,
  releaseSchemaResetLock,
  teardownStep,
} from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const MODEL_WARMUP_TIMEOUT_MS = 180_000;

const SOURCE = "m8-fixture";
const MARKER_PATTERN = /\[\[DOC:([a-z0-9-]+)\]\]/;

// Fixed, wall-clock-independent instants (Assumption A7/D1 are month-day-only
// for recurrence, but every OTHER assertion here — staleness decay,
// plain-window expiry — cares about absolute distance, so every date below is
// picked relative to these two query instants, never to real "now").
const AS_OF_JULY = "2027-07-15T12:00:00.000Z";
const AS_OF_DECEMBER = "2027-12-10T12:00:00.000Z";

const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

interface FixtureDoc {
  sourceID: string;
  content: string; // chunk-level content — carries its own [[DOC:...]] marker only when the CHUNK itself is under test
  assertedAt: string;
  proposition?: { content: string; context: ExtractedContext }; // proposition-level override — the only place recurrence/components/windows can live (LLM-extraction-only fields)
}

// --- Fixture corpus -------------------------------------------------------
// See this file's header comment for what each fact proves. Every doc's
// contextDefaults are IDENTICAL (CONTEXT_DEFAULTS) so scope/trust/sensitivity
// never confound the staleness/recurrence/components assertions below —
// only the field under test varies.

const RECURRING_DEC_PROMO: FixtureDoc = {
  sourceID: "recurring-dec-promo",
  content: "This internal wiki page is used for archiving old promotional planning discussions.",
  assertedAt: "2026-01-01T00:00:00.000Z",
  proposition: {
    content: "Every December we run a special end-of-year discount promotion across all subscription tiers. [[DOC:recurring-dec-promo]]",
    context: {
      epistemicStatus: "stated",
      effectiveFrom: "2020-12-01T00:00:00.000Z",
      effectiveUntil: "2020-12-26T00:00:00.000Z",
      recurrence: "annual",
    },
  },
};

const FRESH_UNDATED: FixtureDoc = {
  sourceID: "fresh-undated",
  content: "Our current support hours are Monday through Friday, 9am to 6pm in the customer's local timezone [[DOC:fresh-undated]]",
  assertedAt: "2027-07-12T00:00:00.000Z", // 3 days before AS_OF_JULY
};

const OLD_UNDATED: FixtureDoc = {
  sourceID: "old-undated",
  content: "Historic support-hours copy retained for archival reference only, superseded long ago [[DOC:old-undated]]",
  assertedAt: "2015-01-01T00:00:00.000Z", // ~12.5 years before AS_OF_JULY
};

const BILLING_FACT: FixtureDoc = {
  sourceID: "billing-config",
  content: "This page contains internal notes about various product configuration workflows.",
  assertedAt: "2027-01-01T00:00:00.000Z",
  proposition: {
    content: "To change your billing cycle, open account settings and update the billing frequency dropdown. [[DOC:billing-config]]",
    context: { epistemicStatus: "stated", components: ["billing"] },
  },
};

const AUTH_FACT: FixtureDoc = {
  sourceID: "auth-config",
  content: "This page contains internal notes about various product configuration workflows as well.",
  assertedAt: "2027-01-01T00:00:00.000Z",
  proposition: {
    content: "To change your authentication method, open account settings and update the auth provider dropdown. [[DOC:auth-config]]",
    context: { epistemicStatus: "stated", components: ["auth"] },
  },
};

const FUTURE_EMBARGO: FixtureDoc = {
  sourceID: "future-embargo",
  content: "This page is a placeholder for upcoming feature documentation not yet ready for publication.",
  assertedAt: "2027-01-01T00:00:00.000Z",
  proposition: {
    content: "Starting next year, a new enterprise SSO tier will be available for all customers. [[DOC:future-embargo]]",
    context: {
      epistemicStatus: "stated",
      effectiveFrom: "2028-01-01T00:00:00.000Z",
      effectiveUntil: "2028-06-01T00:00:00.000Z",
    },
  },
};

const PAST_POLICY: FixtureDoc = {
  sourceID: "past-policy",
  content: "This page is an internal archive of policies that have changed over time.",
  assertedAt: "2020-01-01T00:00:00.000Z",
  proposition: {
    content: "During 2020, the trial period for new signups was extended to 60 days as a promotional measure. [[DOC:past-policy]]",
    context: {
      epistemicStatus: "stated",
      effectiveFrom: "2020-01-01T00:00:00.000Z",
      effectiveUntil: "2020-06-01T00:00:00.000Z",
    },
  },
};

const FILLER_NOTE: FixtureDoc = {
  sourceID: "filler-note",
  content: "A general reference note about internal tooling, carrying no special temporal or component context [[DOC:filler-note]]",
  assertedAt: "2027-01-01T00:00:00.000Z",
};

const ALL_DOCS: FixtureDoc[] = [
  RECURRING_DEC_PROMO,
  FRESH_UNDATED,
  OLD_UNDATED,
  BILLING_FACT,
  AUTH_FACT,
  FUTURE_EMBARGO,
  PAST_POLICY,
  FILLER_NOTE,
];

/** Substring this suite's fake QueryRewriter treats as "history-shaped" — the
 *  one deliberate seam (see file header) standing in for a real LLM actually
 *  recognizing historical intent in the query text. */
const HISTORICAL_TRIGGER = "in past years";

/** The one deliberate fake at this suite's Enricher/QueryRewriter port
 *  boundary (see file header). `extractPropositions` looks up canned output
 *  by the chunk's own content (exact match — every fixture doc above is
 *  short enough to chunk to exactly one chunk whose content equals the
 *  document's own `content`), degrading to `[]` for anything unrecognized —
 *  the SAME degrade-to-empty contract a real Enricher failure would produce
 *  (ingest-pipeline.ts's own "Never throws" convention), never a shortcut. */
class FakeContextEnrichment implements Enricher, QueryRewriter {
  private readonly propositionsByContent = new Map<string, ExtractedProposition[]>();

  constructor(docs: readonly FixtureDoc[]) {
    for (const doc of docs) {
      if (doc.proposition) {
        this.propositionsByContent.set(doc.content, [{ content: doc.proposition.content, context: doc.proposition.context }]);
      }
    }
  }

  async enrichChunk(_content: string, _tenantID: string): Promise<ChunkEnrichment> {
    return { summary: "m8-e2e fixture summary", intent: "reference", questions: [] };
  }

  async extractPropositions(content: string, _tenantID: string): Promise<ExtractedProposition[]> {
    return this.propositionsByContent.get(content) ?? [];
  }

  async summarizeCluster(_chunks: string[], _tenantID: string): Promise<string> {
    throw new Error("m8-e2e: summarizeCluster not exercised by this suite");
  }

  async extractEntities(_content: string, _tenantID: string): Promise<EntityExtraction> {
    return { entities: [], relationships: [] };
  }

  async summarizeCommunity(_memberSummaries: string[], _tenantID: string): Promise<string> {
    throw new Error("m8-e2e: summarizeCommunity not exercised by this suite");
  }

  async hypotheticalAnswer(
    question: string,
    _tenantID: string,
    opts?: { infer?: boolean },
  ): Promise<HypotheticalAnswerResult> {
    const isHistorical = question.toLowerCase().includes(HISTORICAL_TRIGGER);
    return {
      answer: `A hypothetical passage answering: ${question}`,
      inferredContext: opts?.infer === true && isHistorical ? { historical: true } : undefined,
    };
  }
}

describe("M8 context intelligence — recurrence, components, staleness, and query-context inference over the real /mcp transport", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let mcpServer: { server: import("node:http").Server; close: () => Promise<void> };
  let mcpBaseURL: URL;
  let rawApiKeyToken: string;

  beforeAll(async () => {
    // Slow, network-bound warmup first (same ordering rationale as m2's own
    // beforeAll — an idle pg.Client during a multi-minute cold-cache model
    // download risks an idle-connection reset).
    const embedder: Embedder = new XenovaEmbedder();
    const reranker: Reranker = new XenovaReranker(); // rerankEnabled left unset below -> lazy pipeline never loads
    await embedder.embed("warm up the embedding pipeline");
    const tokenCounter = await XenovaTokenCounter.create();

    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await runMigrations(setupClient);

    // --- Tenant + API key via the OWNING modules' public management use
    // cases (rule-testing rule 8) — same pattern as m2's own beforeAll. ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const issueApiKey = new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });

    const provisioned = await provisionTenant.execute({ key: `m8-e2e-tenant-${randomUUID()}`, name: "M8 E2E Tenant" });
    const tenantId = provisioned.tenant.id;

    const issued = await issueApiKey.execute({ tenantId, accessLevel: "internal", subject: "m8-e2e-agent" });
    rawApiKeyToken = issued.token;

    // --- The one deliberate fake port (see file header) + real indexing/
    // pieces, wired the same way apps/server/src/main.ts wires them. ---
    const fakeEnrichment = new FakeContextEnrichment(ALL_DOCS);
    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);
    const graphStore: GraphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);
    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker,
      enricher: fakeEnrichment,
      embedder,
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
    });

    // --- Seed the fixture corpus through the PUBLIC, connector-facing
    // DocumentIngest port — never raw SQL (rule-testing rule 8), same
    // convention tools/golden-set-search-eval.ts already established. ---
    for (const doc of ALL_DOCS) {
      await documentIngest.indexDocument({
        tenantId,
        source: SOURCE,
        sourceID: doc.sourceID,
        sourceUrl: null,
        title: doc.sourceID,
        content: doc.content,
        format: "plaintext" as DocumentFormat,
        assertedAt: doc.assertedAt,
        metadata: {},
        contextDefaults: CONTEXT_DEFAULTS,
      });
    }

    // --- The real read path + real mcp-server transport, SEARCH_INFER_CONTEXT
    // ON (Assumption A6's search-side consumption gate — construction-time
    // here, the same value the composition root would thread from
    // SearchConfig.inferQueryContext once the flag default is flipped). ---
    const indexQuery: IndexQuery = new PgIndexQuery({ default: pool }, tenantResolver, graphStore);
    const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
    const rankingPolicy = new RankingPolicy();
    const searchUseCase = new Search({
      embedder,
      queryRewriter: fakeEnrichment,
      indexQuery,
      queryPlanner,
      rankingPolicy,
      inferQueryContext: true,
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
    // Guarded via the shared `teardownStep` helper (support/schema-reset.ts)
    // rather than a bare `await mcpServer.close()`: if `beforeAll` threw
    // before `mcpServer` was assigned, an unguarded call here throws a
    // TypeError that would abort this whole hook BEFORE the DB cleanup
    // below ever runs — leaving tables behind to collide with the NEXT
    // suite's `runMigrations` ("relation ... already exists"). This exact
    // cross-suite flake was previously reproduced in m1/m2/m3/m6-webhook/m7
    // (their own unguarded `afterAll`s) and is now fixed at the source in
    // all of them using this same helper, not only worked around here.
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    // `runMigrations` (this suite's `beforeAll`) applies every module's
    // migrations, not only indexing/'s (support/schema-reset.ts's own doc
    // comment) — connectors/runtime's and connectors/webhook's tables are
    // CREATEd as a side effect even though this suite never uses them, and
    // were missing from this list until a real cross-suite collision proved
    // it: without these, this suite's own leftover `connector_sync_state`
    // collided with the NEXT runMigrations-calling suite's own `beforeAll`
    // ("relation ... already exists") — the exact same class of bug as
    // every sibling E2E file's own list (m1/m2/m3/m6-webhook/m7) already
    // guards against.
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  async function search(
    query: string,
    queryContext: Record<string, unknown>,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{ results: Array<{ content: string; fact_context: Record<string, unknown> | null }>; next_cursor: string | null }> {
    const client = new Client({ name: "m8-e2e-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(mcpBaseURL, {
      requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } },
    });
    await client.connect(transport);
    try {
      const result = await client.callTool({
        name: "knowhow_search",
        arguments: { query, query_context: queryContext, ...opts },
      });
      expect(result.isError).not.toBe(true);
      const textBlock = (result.content as Array<{ type: string; text?: string }>).find((b) => b.type === "text");
      expect(textBlock?.text).toBeDefined();
      return JSON.parse(textBlock!.text!) as {
        results: Array<{ content: string; fact_context: Record<string, unknown> | null }>;
        next_cursor: string | null;
      };
    } finally {
      await client.close();
    }
  }

  function markersOf(results: Array<{ content: string }>): string[] {
    return results.map((r) => r.content.match(MARKER_PATTERN)?.[1]).filter((m): m is string => m !== undefined);
  }

  it(
    "July query (no special context): the recurring December fact is absent, and the fresh undated fact outranks the old undated one (WP2 staleness decay)",
    async () => {
      const { results } = await search(
        "what facts are currently true about our promotions and support policies",
        { as_of: AS_OF_JULY },
        { limit: 50 },
      );
      const markers = markersOf(results);

      expect(markers).not.toContain("recurring-dec-promo");
      expect(markers).toContain("fresh-undated");
      expect(markers).toContain("old-undated");
      expect(markers.indexOf("fresh-undated")).toBeLessThan(markers.indexOf("old-undated"));
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "explicit components context: the billing-tagged fact outranks the auth-tagged fact for a caller asking about billing (D2/WP4)",
    async () => {
      const { results } = await search(
        "what do we currently do regarding account configuration",
        { as_of: AS_OF_JULY, components: ["billing"] },
        { limit: 50 },
      );
      const markers = markersOf(results);

      expect(markers).toContain("billing-config");
      expect(markers).toContain("auth-config");
      expect(markers.indexOf("billing-config")).toBeLessThan(markers.indexOf("auth-config"));
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "December query: the recurring December fact is present (D1/WP3 — any anchor year, in-season)",
    async () => {
      const { results } = await search(
        "what facts are currently true about our promotions and support policies",
        { as_of: AS_OF_DECEMBER },
        { limit: 50 },
      );
      const markers = markersOf(results);

      expect(markers).toContain("recurring-dec-promo");
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "history-shaped query with include_expired OMITTED, flag on: out-of-season/past-expired facts are admitted with context annotations, but the not-yet-effective fact stays absent (D3/WP5, Assumption A8.1's past-only bound)",
    async () => {
      // include_expired deliberately OMITTED from query_context — the
      // caller-omitted-only rule (A8.2) is what lets the inferred
      // `historical` marker take effect at all.
      const { results, next_cursor } = await search(
        `what were our promotions and policies ${HISTORICAL_TRIGGER}`,
        { as_of: AS_OF_JULY },
      );
      const markers = markersOf(results);

      expect(markers).toContain("recurring-dec-promo");
      expect(markers).toContain("past-policy");
      expect(markers).not.toContain("future-embargo");

      const recurringResult = results.find((r) => r.content.includes("[[DOC:recurring-dec-promo]]"));
      expect(recurringResult?.fact_context).not.toBeNull();
      expect(recurringResult?.fact_context?.["recurrence"]).toBe("annual");
      const pastPolicyResult = results.find((r) => r.content.includes("[[DOC:past-policy]]"));
      expect(pastPolicyResult?.fact_context).not.toBeNull();
      expect(pastPolicyResult?.fact_context?.["effective_until"]).toBe("2020-06-01T00:00:00.000Z");

      // 12 candidates are visible under this widened context (8 chunks,
      // always visible + 4 propositions: recurring/past-policy admitted by
      // the widening, billing/auth always visible since undated) — strictly
      // more than the default page size (10), so this request must paginate.
      expect(next_cursor).not.toBeNull();
      expect(results.length).toBe(10);

      // --- Continuation: same query/query_context, real MCP call, cursor
      // only difference — proves the resolved widening carries across pages
      // (A8.3/A8.4) without re-inference and without InvalidCursorError. ---
      const page2 = await search(
        `what were our promotions and policies ${HISTORICAL_TRIGGER}`,
        { as_of: AS_OF_JULY },
        { cursor: next_cursor! },
      );
      expect(page2.results.length).toBeGreaterThan(0);
      expect(page2.next_cursor).toBeNull();

      const combinedMarkers = new Set([...markers, ...markersOf(page2.results)]);
      expect(combinedMarkers).toEqual(
        new Set(["recurring-dec-promo", "past-policy", "billing-config", "auth-config", "fresh-undated", "old-undated", "filler-note"]),
      );
      expect(combinedMarkers.has("future-embargo")).toBe(false);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});
