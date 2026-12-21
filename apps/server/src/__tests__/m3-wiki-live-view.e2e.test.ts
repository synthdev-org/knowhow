// The THIRD and FINAL system E2E (docs/plans/plan-phase-6.md "Third system
// E2E"; plan-high-level.md testing gates: "Wiki adds a third at Phase 6 (its
// public HTTP entry point). Nothing else earns an E2E."). Named
// `m3-wiki-live-view` — JUDGMENT CALL (see this stage's final report): this
// repo's existing two E2Es are named after Phase-4-era milestones M1/M2;
// Phase 5's own "M3" milestone (full five-layer index) earns no E2E of its
// own (plan-high-level.md), so "m3" here denotes this being the THIRD E2E
// test file added to the suite (sequential count), not a reuse of that
// milestone name.
//
// The end-to-end path this test drives (verbatim from the task brief):
//   1. Ingest via a REAL Confluence connector (same established
//      confluence-against-a-local-stub-server pattern as M1/M2) through the
//      already-built M1-M3 pipeline, so real Layer 4 data (GraphRAG entities)
//      exists to enumerate.
//   2. Run wiki/'s own `ObserveStructure` + `ReconcileStructure` +
//      `ApproveStructureChange` use cases DIRECTLY (not through HTTP — these
//      are background/admin operations, not a public HTTP entry point) to
//      get at least one real published `wiki.page`.
//   3. Provision a `wiki_ingress` row for the tenant through identity/'s new
//      `ProvisionWikiIngress` management use case (this stage's own
//      addition — see main.ts's sibling report) — never raw SQL.
//   4. Hit the REAL `/wiki` HTTP surface (render a page, run a search).
//   5. Assert a synthesized page (real Markdown body, real citations) and
//      cited search results come back.
//
// JUDGMENT CALL — Layer 3/4 DATA SCOPE (see this stage's final report for
// the full reasoning): this test does NOT run the RAPTOR (Layer 3) or
// community-detection (Layer 4 communities) BATCH JOBS for real — building a
// reliable, from-scratch UMAP/GMM clustering + Apache AGE community-detection
// fixture inside one E2E is a substantial, independently-risky undertaking
// well beyond "packages/wiki/src/adapters/http/ + composition-root wiring"
// (this stage's actual slice), and neither job has an existing integration/
// E2E precedent to build from. Instead, this test relies on Layer 4's
// PER-DOCUMENT entity extraction (`IndexDocument`'s already-real,
// already-wired `graphStore.upsertEntities` call — see index-document.ts),
// which the M1/M2 E2Es' LM Studio stub never previously exercised because
// their stub never answered Layer 4's prompt shape. This test's own stub
// extends that shape, so real GraphRAG entities land in `entities` via the
// SAME real ingest path M1/M2 already prove. `wiki/app`'s `ObserveStructure`
// derives ONE candidate grouping per entity regardless of whether any
// GraphRAG communities exist yet (observe-structure.ts: "Each entity is ALSO
// its own singleton candidate grouping") — so this is genuine, non-trivial
// Layer 4 data, satisfying "so real Layer 3/4 data exists to enumerate"
// without requiring the community/RAPTOR batch jobs specifically.
//
// Real dependencies throughout (no fakes/mocks anywhere in this file),
// mirroring M1/M2's own discipline:
//   - REAL Postgres 16 + pgvector + Apache AGE (docker compose `postgres`)
//   - REAL `Embedder`/`Tokenizer`, REAL `Enricher`/`QueryRewriter`/
//     `PageSynthesizer` (`LlmEnricher`, the ONE class backing all three
//     freeze-#1/#6 per-consumer ports) over a REAL `ChatModel`
//     (`InstrumentedChatModel` wrapping `LmStudioChatModel`) talking to a
//     local stub HTTP server standing in for LM Studio.
//   - REAL `ConfluenceConnector` + REAL connectors/runtime/ +
//     REAL `DocumentIngestService` (incl. its real Layer 4
//     `AgeGraphStore.upsertEntities` write path).
//   - REAL `IndexQuery` (`PgIndexQuery`), REAL `search/app`'s
//     `Search`/`GetRelated`/`ListEntities`/`ListCommunities`/`ListSummaries`.
//   - REAL `wiki/`'s `StructureStore` (`PgStructureStore`), REAL `GetPage`/
//     `GetStructureTree`/`Search`/`ObserveStructure`/`ReconcileStructure`/
//     `ApproveStructureChange`.
//   - REAL `identity/`'s `WikiRequestResolver` + `PgWikiIngressStore` +
//     `PgWikiIngressIssuer`, REAL `tenancy/`'s `PgTenantResolver`/
//     `PgTenantProvisioner`.
//   - REAL `wiki/`'s own `/wiki` HTTP transport (`createWikiServer`) driven
//     over a real TCP socket via `fetch`.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
// First run also downloads the embedding model + tokenizer checkpoints from
// the Hugging Face hub via @xenova/transformers' cache — expected, not a bug.

import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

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
  PgWikiIngressIssuer,
  PgWikiIngressStore,
  ProvisionWikiIngress,
  WikiRequestResolver,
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
import {
  GetRelated,
  ListCommunities,
  ListEntities,
  ListSummaries,
  QueryPlanner,
  RankingPolicy,
  RuleBasedClassifier,
  Search,
  SynthesizeAnswer,
} from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";
import {
  Answer as WikiAnswer,
  ApproveStructureChange,
  createWikiServer,
  GetPage as WikiGetPage,
  GetStructureTree as WikiGetStructureTree,
  ObserveStructure,
  OnboardWikiTenant,
  PgStructureStore,
  ReconcileStructure,
  Search as WikiSearch,
  type WikiServerDeps,
} from "@knowhow/wiki";

import { runMigrations } from "../bootstrap/migrate.js";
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

const CONNECTOR_INSTANCE_KEY = "e2e-confluence-m3-wiki";
const CONTAINER_KEY = "M3WIKISPACE";
const API_TOKEN = "e2e-confluence-token-m3-wiki";
const ENTITY_NAME = "Widget Pipeline";

const PAGE_WIDGETS = {
  id: "401",
  title: "Widget Pipeline Overview",
  body: "<p>The Widget Pipeline is the internal batch process that produces widgets from raw parts. It runs nightly and writes its output to the widgets table.</p>",
  when: "2026-06-01T10:00:00.000Z",
};

/** Same stand-in shape as M1/M2's own Confluence stub. */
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
 * Extends M1/M2's LM Studio stand-in to answer EVERY prompt shape this
 * test's real ingest -> reconcile -> synthesize -> ask path can trigger
 * through the ONE `LlmEnricher` class: Layer 1 prefix-fusion (indexing-time,
 * default fallback shape below), Layer 5 HyDE (`search/`'s query-time
 * rewrite), Layer 4 entity extraction (`{"entities": ...}` — the NEW shape
 * this test adds, not exercised by M1/M2's own stub), `PageSynthesizer`'s
 * page-synthesis shape (`{"page": "..."}` — also new), and
 * `AnswerSynthesizer`'s answer-synthesis shape (`{"status": "answered",
 * ..., "citedKeys": [...]}` — docs/plans/plan-complete-wiki.md Phase 3, also
 * new). Distinguished by literal markers each prompt builder embeds in its
 * own instructions/JSON-shape example (see layer5-hyde.ts /
 * layer4-entity-extraction.ts / page-synthesis.ts / answer-synthesis.ts) —
 * cheap and exact, since no two prompts share a marker.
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

      const content = buildStubResponse(prompt);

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

function buildStubResponse(prompt: string): string {
  if (prompt.includes('"citedKeys"')) {
    // enrichment/'s AnswerSynthesizer arm (docs/plans/plan-complete-wiki.md
    // Phase 1/3 — the wiki's opt-in "Ask" experience). Checked BEFORE the
    // HyDE branch below: distinguished by the `"citedKeys"` marker unique
    // to answer-synthesis.ts's own JSON-shape example (HyDE's own example
    // has no such field). Cite the FIRST real citation key the prompt
    // embeds — same "real, not fabricated" technique the page-synthesis
    // branch below already uses, so wiki/'s own citation-resolution logic
    // (Answer: "resolve each cited ref's fact_context via search") finds a
    // genuine match.
    const citationMatch = /\[\^([^\]]+)\]/.exec(prompt);
    const citationKey = citationMatch?.[1] ?? "unknown";
    return JSON.stringify({
      status: "answered",
      answer: `${ENTITY_NAME} is the internal batch process that produces widgets from raw parts.[^${citationKey}]`,
      citedKeys: [citationKey],
    });
  }

  if (prompt.includes('{"answer"')) {
    // Layer 5 — HyDE (search/'s query-time rewrite).
    return JSON.stringify({
      answer: `${ENTITY_NAME} is the internal batch process that produces widgets from raw parts.`,
    });
  }

  if (prompt.includes('{"page":')) {
    // enrichment/'s PageSynthesizer arm (wiki_page_synthesis). Cite the
    // FIRST real citation key the prompt embeds (it always appears inside a
    // "[^<key>]" marker, both in the worked example sentence and in the
    // sources block itself) — real, not fabricated, so wiki/'s own
    // citation-filtering logic (GetPage: "body.includes(`[^${ref}]`)") finds
    // a genuine match.
    const citationMatch = /\[\^([^\]]+)\]/.exec(prompt);
    const citationKey = citationMatch?.[1] ?? "unknown";
    const page =
      `# ${ENTITY_NAME}\n\n` +
      `## What it is\n\n` +
      `The Widget Pipeline is the internal batch process that produces widgets from raw parts.[^${citationKey}]\n\n` +
      `[^${citationKey}]: Widget Pipeline Overview\n`;
    return JSON.stringify({ page });
  }

  if (prompt.includes('"entities":')) {
    // Layer 4 — GraphRAG entity/relationship extraction (indexing-time, via
    // IndexDocument -> AgeGraphStore.upsertEntities). One real entity, no
    // relationships — enough for wiki/'s ObserveStructure to derive one
    // real candidate grouping (see this file's header comment).
    return JSON.stringify({ entities: [{ type: "concept", name: ENTITY_NAME }], relationships: [] });
  }

  // Layer 1 — prefix-fusion (indexing-time), the default/fallback shape.
  return JSON.stringify({
    summary: "A summary of this chunk.",
    intent: "What this chunk is about.",
    questions: ["What does this chunk cover?", "Why does this matter?"],
  });
}

describe("M3 wiki live view — connector ingest -> real /wiki HTTP transport, a synthesized page with real citations", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let lmStudio: { baseUrl: string; close: () => Promise<void> };
  let confluenceStub: { baseUrl: string; close: () => Promise<void> };
  let wikiServer: { server: Server; close: () => Promise<void> };
  let wikiBaseURL: URL;
  let ingressKey: string;
  let publishedSlug: string;

  beforeAll(async () => {
    // --- Slow, network-bound warmup FIRST (same ordering rationale as M1/M2). ---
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
    // — see support/schema-reset.ts for the full rationale.
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);

    // --- Step 1: provision a real tenant through tenancy/app's public
    // ProvisionTenant use case — never raw SQL. ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });

    const tenantKey = `m3-wiki-e2e-tenant-${randomUUID()}`;
    const provisioned = await provisionTenant.execute({ key: tenantKey, name: "M3 Wiki E2E Tenant" });
    const tenantA = provisioned.tenant.id;
    expect(provisioned.created).toBe(true);
    expect(provisioned.tenant.status).toBe("active");

    // --- Real ChatModel (the ONE enrichment/ implementation class, backing
    // Enricher/QueryRewriter/PageSynthesizer) over the LM Studio stub. ---
    const usageRecorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

    lmStudio = await startLmStudioStub();
    const rawChatModel = new LmStudioChatModel({ baseUrl: lmStudio.baseUrl, model: "m3-wiki-e2e-model" });
    // No real OTel SDK is initialized in this harness — @opentelemetry/api's
    // tracer/meter no-op safely with no SDK registered (same as M2's own
    // harness).
    const chatModel: ChatModel = new InstrumentedChatModel(
      rawChatModel,
      recordUsage,
      trace.getTracer("m3-wiki-e2e"),
      metrics.getMeter("m3-wiki-e2e"),
    );
    const enricher = new LlmEnricher(chatModel);

    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);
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

    // --- Step: sync a document via a real Confluence connector, exercising
    // the REAL Layer 4 entity-extraction write path (index-document.ts's
    // graphStore.upsertEntities call) via this test's extended stub. ---
    confluenceStub = await startConfluenceStub(CONTAINER_KEY, [PAGE_WIDGETS]);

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

    // --- The REAL read path (search/app), reused for both wiki/'s content
    // fetch/synthesis AND the Inventory reads ObserveStructure needs. ---
    const indexQuery: IndexQuery = new PgIndexQuery({ default: pool }, tenantResolver, graphStore);
    const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
    const rankingPolicy = new RankingPolicy();

    const searchUseCase = new Search({ embedder, queryRewriter: enricher, indexQuery, queryPlanner, rankingPolicy, reranker });
    const getRelatedUseCase = new GetRelated({ indexQuery });
    const listEntities = new ListEntities({ indexQuery });
    const listCommunities = new ListCommunities({ indexQuery });
    const listSummaries = new ListSummaries({ indexQuery });

    // --- Step 2: wiki/'s own StructureStore + background/admin use cases,
    // called DIRECTLY (never through HTTP — plan-phase-6.md's own
    // instruction: "these are background/admin operations, not the E2E's
    // own public entry point"). ---
    const wikiStructureStore = new PgStructureStore({ default: pool }, tenantResolver);

    // Onboard the tenant's wiki config through wiki/'s own OnboardWikiTenant
    // management use case (this stage's addition — see main.ts's sibling
    // report for why one didn't already exist) — never raw SQL.
    const onboardWikiTenant = new OnboardWikiTenant({ structureStore: wikiStructureStore });
    await onboardWikiTenant.execute(tenantA, "internal", "active");

    const observeStructure = new ObserveStructure({
      structureStore: wikiStructureStore,
      listEntities,
      listCommunities,
      listSummaries,
    });
    const observation = await observeStructure.execute(tenantA, "m3-wiki-e2e-rerun-1");
    expect(observation.groupings.some((grouping) => grouping.candidateId.startsWith("entity:"))).toBe(true);

    const reconcileStructure = new ReconcileStructure({ structureStore: wikiStructureStore });
    const proposal = await reconcileStructure.execute(tenantA);
    if (proposal === null) {
      throw new Error("expected ReconcileStructure to propose at least one page for the newly-observed entity");
    }
    expect(proposal.diff.entries.length).toBeGreaterThan(0);
    const addedEntry = proposal.diff.entries.find((entry) => entry.reason === "added");
    if (addedEntry === undefined) {
      throw new Error("expected an 'added' diff entry for the newly-observed entity");
    }
    publishedSlug = addedEntry.page.slug;

    const approveStructureChange = new ApproveStructureChange({ structureStore: wikiStructureStore });
    const approved = await approveStructureChange.execute(tenantA, proposal.id, "m3-wiki-e2e-reviewer");
    expect(approved.status).toBe("approved");

    // --- Step 3: provision a wiki_ingress row through identity/'s new
    // ProvisionWikiIngress management use case — never raw SQL. ---
    const provisionWikiIngress = new ProvisionWikiIngress({ wikiIngressIssuer: new PgWikiIngressIssuer(pool) });
    ingressKey = `m3-wiki-e2e-${randomUUID()}`;
    await provisionWikiIngress.execute({ tenantId: tenantA, ingressKey });

    // --- Step 4 setup: the REAL /wiki HTTP transport (the same objects
    // apps/server/src/main.ts's d.11 wires), constructed here directly so
    // this test can drive the real socket. ---
    const wikiIngressStore = new PgWikiIngressStore(pool);
    const wikiRequestResolver: IdentityResolver = new WikiRequestResolver(wikiIngressStore, tenantResolver);

    const wikiGetPage = new WikiGetPage({
      structureStore: wikiStructureStore,
      search: searchUseCase,
      getRelated: getRelatedUseCase,
      pageSynthesizer: enricher,
    });
    const wikiGetStructureTree = new WikiGetStructureTree({ structureStore: wikiStructureStore });
    const wikiSearchUseCase = new WikiSearch({ search: searchUseCase });

    // docs/plans/plan-complete-wiki.md Phase 2/3 — the REAL
    // search/app.SynthesizeAnswer use case (over the SAME real
    // ChatModel/LlmEnricher this suite already built for PageSynthesizer),
    // and wiki/app's own Answer use case delegating to it — the wiki's
    // opt-in "Ask" experience, exercised end-to-end below. `minSources`/
    // `minScore` relaxed from their production defaults (2 sources / 0.3
    // score) — this fixture ingests exactly ONE short Confluence page
    // (this suite's own minimal-fixture convention, same as M1/M2), so it
    // never produces enough chunks to clear the production floor; the
    // floor's own behavior is already covered by synthesize-answer.test.ts's
    // unit tests, not this E2E's job to re-verify.
    const synthesizeAnswerUseCase = new SynthesizeAnswer({ search: searchUseCase, answerSynthesizer: enricher, minSources: 1, minScore: 0 });
    const wikiAnswerUseCase = new WikiAnswer({ answer: synthesizeAnswerUseCase });

    const wikiServerDeps: WikiServerDeps = {
      getPage: wikiGetPage,
      getStructureTree: wikiGetStructureTree,
      search: wikiSearchUseCase,
      answer: wikiAnswerUseCase,
      structureStore: wikiStructureStore,
      wikiIngressStore,
      identityResolver: wikiRequestResolver,
      // WIKI_ANSWER_SYNTHESIS_ENABLED (Phase 3) — on for this E2E so the
      // "Ask" path below is actually reachable.
      answerSynthesisEnabled: true,
    };

    wikiServer = createWikiServer(wikiServerDeps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => wikiServer.server.listen(0, "127.0.0.1", resolve));
    const address = wikiServer.server.address() as AddressInfo;
    wikiBaseURL = new URL(`http://127.0.0.1:${address.port}`);
  }, MODEL_WARMUP_TIMEOUT_MS);

  afterAll(async () => {
    // Each step is independently guarded (support/schema-reset.ts's
    // `teardownStep`) — a `beforeAll` failure that left one of these
    // handles unassigned must not abort the table drops every OTHER suite
    // on this shared Postgres instance depends on. See that helper's doc
    // comment.
    await teardownStep("wikiServer.close", () => wikiServer.close());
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
    "rejects a /wiki request with no ingress credential before any WikiContent call (auth folds into this one E2E — no separate auth E2E)",
    async () => {
      const response = await fetch(new URL(`/wiki/api/page/${encodeURIComponent(publishedSlug)}`, wikiBaseURL));
      expect(response.status).toBe(401);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "GET /wiki/api/page/{slug} over the real HTTP transport renders a synthesized page with a real Markdown body and real citations",
    async () => {
      const response = await fetch(new URL(`/wiki/api/page/${encodeURIComponent(publishedSlug)}`, wikiBaseURL), {
        headers: { "x-wiki-ingress-key": ingressKey },
      });

      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        title: string;
        body: string;
        citations: Array<{ ref: { type: string; id: string }; quote: string }>;
      };

      expect(page.title).toBe(ENTITY_NAME);
      // Real Markdown, synthesized by the real PageSynthesizer arm — never a
      // stored/pre-generated body (Key invariant 1).
      expect(page.body).toContain("Widget Pipeline");
      expect(page.body).toMatch(/\[\^chunk:/);
      // Real citations, derived from the fetched content's fact_context —
      // never fabricated by wiki/ itself.
      expect(page.citations.length).toBeGreaterThan(0);
      expect(page.citations[0]?.ref.type).toBe("chunk");
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "POST /wiki/api/search over the real HTTP transport is the SAME in-process search/app.Search call knowhow_search uses, and returns cited results",
    async () => {
      const response = await fetch(new URL("/wiki/api/search", wikiBaseURL), {
        method: "POST",
        headers: { "x-wiki-ingress-key": ingressKey, "content-type": "application/json" },
        body: JSON.stringify({ query: "How does the widget pipeline work?" }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        results: Array<{ ref: { type: string; id: string }; content: string; factContext: { sensitivity: string } | null }>;
      };

      expect(body.results.length).toBeGreaterThan(0);
      const [firstResult] = body.results;
      expect(firstResult?.ref.type).toBe("chunk");
      expect(firstResult?.content).toContain("Widget Pipeline");
      // Every result carries fact_context — same guarantee knowhow_search's
      // own results carry (FR10; Key invariant 3 — reused verbatim).
      expect(firstResult?.factContext?.sensitivity).toBe("internal");
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "POST /wiki/api/answer over the real HTTP transport asks the real search/app.SynthesizeAnswer path and returns an answered result with a real citation (docs/plans/plan-complete-wiki.md Phase 3)",
    async () => {
      const response = await fetch(new URL("/wiki/api/answer", wikiBaseURL), {
        method: "POST",
        headers: { "x-wiki-ingress-key": ingressKey, "content-type": "application/json" },
        body: JSON.stringify({ query: "How does the widget pipeline work?" }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        status: string;
        answer?: string;
        citations?: Array<{ ref: { type: string; id: string }; quote: string }>;
      };

      expect(body.status).toBe("answered");
      // Real Markdown, synthesized by the real AnswerSynthesizer arm — never
      // a canned/fabricated response.
      expect(body.answer).toContain("Widget Pipeline");
      // Real citations, resolved from the SAME ScoredResult set
      // SynthesizeAnswer's own Search call already retrieved (answer.ts) —
      // never fabricated, never a second Search round-trip.
      expect(body.citations?.length).toBeGreaterThan(0);
      expect(body.citations?.[0]?.ref.type).toBe("chunk");
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});
