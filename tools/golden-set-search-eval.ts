// WP2 minimal golden-set harness (docs/plans/plan-context-intelligence.md
// WP2 — "Minimal golden-set harness"; spec-search.md "Success metrics":
// "a small golden query set ... scored on precision@10/MRR ... run against
// it before and after any change to [ranking] defaults"). An EVALUATION
// ARTIFACT run manually and recorded in PRs, per spec-search.md's own
// framing — NOT a CI test (mirrors WP2's own Tests subsection: "the harness
// script itself is exercised by running it").
//
// WP6 extension (docs/plans/plan-context-intelligence.md WP6 — "extend WP2's
// golden-set harness with seasonal/component/history queries + known-
// relevant refs and actually run it before/after enabling
// SEARCH_INFER_CONTEXT"): three new query categories (`q8`-`q10` in
// fixtures/golden-set.json) plus `SEARCH_INFER_CONTEXT=true` (env, mirroring
// the real app's own flag name) to construct `Search` with
// `inferQueryContext: true`, same as apps/server/src/main.ts would once A6's
// default flips. Printed per-query below (`inference: <outcome>/<widened>`)
// so this is visible in the artifact itself, not just in prose.
//
// LIVE LLM (opt-in): set `GOLDEN_SET_LLM_PROVIDER=lm-studio` (or `bedrock`,
// with `BEDROCK_REGION`/AWS credentials in the environment) to wire a real
// `LlmEnricher` — same `InstrumentedChatModel`-wrapped construction
// apps/server/src/main.ts uses — instead of the `NoLlmEnrichment` stand-in
// below. Left OFF by default (unset) so running this script never makes an
// unexpected network/local-model call for a reader who hasn't set one up.
// Only with this opted in do D1's recurring-window filter, D2's components
// ranking boost, and D3's inferred-historical widening actually exercise
// their real extraction/inference logic — with it off, `recurrence`/
// `components` are LLM-extraction-only fields (spec-fact-context.md axis 11)
// that simply never populate, and q8-q10 always show "fallback"/false.
//
// Standalone script, run via `tsx` (root script "eval:golden-set" points
// here) — same status as apps/server/src/tooling/run-migrations-cli.ts /
// wiki-admin-cli.ts / tools/smoke-connector-health.mjs: not part of any
// package's importable barrel (architecture rule 14 governs module public
// surfaces, not one-off ops/eval tooling like this).
//
// What it does:
//   1. Provisions one fresh tenant through tenancy/'s own public
//      `ProvisionTenant` use case (never raw SQL — rule-testing rule 8's
//      "public entry points only" convention, same one m2's E2E and
//      wiki-admin-cli.ts already follow).
//   2. Seeds the corpus in tools/fixtures/golden-set.json through
//      indexing/'s public, connector-facing `DocumentIngest` port
//      (`DocumentIngestService` — the SAME class every real connector
//      delivers through, wired the SAME way apps/server/src/main.ts wires
//      it) — a PUBLIC ingestion path, not a deep import into indexing's
//      internals.
//   3. Runs every query in that fixture through search/app's real `Search`
//      use case (the same class mcp-server/ and wiki/ call), against the
//      real `PgIndexQuery`/`RankingPolicy`/`QueryPlanner` — nothing faked
//      inside search/ or indexing/.
//   4. Prints precision@10 and MRR, per query and aggregated.
//
// What's real vs. deliberately stood in for a live LLM (documented per this
// task's own instructions — "if something can't be exercised in this
// sandbox ... say so explicitly"):
//   - REAL, always: tenancy/ (PgTenantProvisioner/PgTenantResolver),
//     embedding/ (XenovaEmbedder + XenovaTokenCounter — a local ONNX model,
//     no network call needed once its files are cache-warm), indexing/
//     (DefaultChunker, PgDocumentStore, AgeGraphStore, DocumentIngestService,
//     PgIndexQuery), search/ (Search, RankingPolicy, QueryPlanner/
//     RuleBasedClassifier) — every one of these is the actual production
//     class, constructed the same way apps/server/src/main.ts constructs it.
//   - enrichment/'s `Enricher`/`QueryRewriter` ports: REAL when
//     `GOLDEN_SET_LLM_PROVIDER` opts in (see "LIVE LLM" above) — a real
//     `LlmEnricher` against a real `InstrumentedChatModel`-wrapped
//     `LmStudioChatModel`/`BedrockChatModel`. STOOD IN (`NoLlmEnrichment`,
//     fails every call synchronously) otherwise — the default, so a reader
//     with no local LLM configured still gets a meaningful run. This is NOT
//     a shortcut around production logic even in the stood-in case: every
//     one of indexing's ingest-pipeline call sites already wraps
//     `Enricher.enrichChunk`/`extractPropositions`/`extractEntities` in a
//     try/catch that degrades to raw content / `[]` propositions / no graph
//     contribution (packages/indexing/src/app/ingest-pipeline.ts, "Never
//     throws for an enrichment failure"), and search/'s `Search.resolveVector`
//     has the SAME mandatory fallback for `QueryRewriter.hypotheticalAnswer`
//     (spec-search.md Degradation table: "Search never fails because HyDE
//     did"). Failing fast in the stood-in case exercises those real,
//     already-unit-tested degrade paths for real, rather than skipping
//     them — the honest baseline is "no chunk summaries/propositions/entity
//     graph, every query embeds raw (never HyDE)", exactly what a
//     self-hosted deploy with a misconfigured/unreachable LLM provider would
//     also see. Without the live LLM, today's numbers are a *retrieval-only*
//     (embedding + ranking) baseline, not a full-pipeline one — recorded
//     here rather than glossed over.
//
// Prerequisites (mirrors tools/smoke-connector-health.mjs's own
// precondition style — this script does not perform these steps itself):
//   - The `postgres` compose service up and migrated:
//       docker compose up -d --wait postgres
//       pnpm run migrate:apply
//   - The embedding model already cache-warm (it is, after any `pnpm
//     install` + one prior run/test that constructed XenovaEmbedder — first
//     run in a fresh environment downloads it from the HF hub instead).
//
// Usage:
//   POSTGRES_DB=knowhow_ci POSTGRES_USER=knowhow_ci POSTGRES_PASSWORD=knowhow_ci \
//   pnpm run eval:golden-set
//
// (POSTGRES_HOST/POSTGRES_PORT default to localhost/5432, same as
// apps/server/src/tooling/run-migrations-cli.ts.)
//
// Exits non-zero only on a genuine execution failure (DB unreachable,
// ingestion error, etc.) — the precision@10/MRR numbers themselves are never
// a pass/fail gate here (spec-search.md: this is a tuning instrument, not a
// CI assertion).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { metrics, trace } from "@opentelemetry/api";
import { Pool } from "pg";

import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";
import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import type {
  ChunkEnrichment,
  EntityExtraction,
  Enricher,
  ExtractedProposition,
  HypotheticalAnswerResult,
  QueryRewriter,
} from "@knowhow/enrichment";
import { LlmEnricher } from "@knowhow/enrichment";
import { InstrumentedChatModel } from "@knowhow/llm-provider";
import { RecordUsage } from "@knowhow/llm-usage";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgIndexQuery,
  type ContextDefaults,
  type DocumentFormat,
  type DocumentIngest,
  type GraphStore,
  type IndexQuery,
} from "@knowhow/indexing";
import { QueryPlanner, RankingPolicy, RuleBasedClassifier, Search, type QueryContext } from "@knowhow/search";
import { BoundedConcurrencyReranker, MemoizingReranker, XenovaReranker, type Reranker } from "@knowhow/reranking";

import { buildRawChatModel, CapturingUsageRecorder, enabledUnlessLiterallyFalse, NOOP_TENANT_RESOLVER } from "./eval-support.js";
import { buildRankingWeightsFromEnv, positiveIntegerOrUndefined } from "./ranking-weights-from-env.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(CURRENT_DIR, "fixtures", "golden-set.json");

const POSTGRES_HOST = process.env.POSTGRES_HOST ?? "localhost";
const POSTGRES_PORT = process.env.POSTGRES_PORT ?? "5432";
const POSTGRES_DB = process.env.POSTGRES_DB;
const POSTGRES_USER = process.env.POSTGRES_USER;
const POSTGRES_PASSWORD = process.env.POSTGRES_PASSWORD;

const SEARCH_LIMIT = 10;
const MARKER_PATTERN = /\[\[DOC:([a-z0-9-]+)\]\]/;

// --- Fixture shape -----------------------------------------------------

interface FixtureCorpusEntry {
  sourceID: string;
  title: string;
  assertedAtDaysAgo: number;
  content: string;
}

interface FixtureQuery {
  id: string;
  query: string;
  relevant: string[];
  note?: string;
  // WP6 extension (docs/plans/plan-context-intelligence.md WP6 — "extend
  // WP2's golden-set harness with seasonal/component/history queries + known-
  // relevant refs"). Per-query overrides onto the shared base QueryContext
  // below, mirroring the exact fields spec-mcp-server.md's wire
  // `query_context` exposes: an absolute ISO `asOf` (seasonal/history
  // queries need a FIXED calendar date, unlike the pricing trio's
  // run-relative `assertedAtDaysAgo`, since D1's recurrence axis is a
  // month-day concept, not an age one), an explicit `includeExpired`, and
  // `components` (D2's ranking axis).
  asOf?: string;
  includeExpired?: boolean;
  components?: string[];
}

interface Fixture {
  source: string;
  contextDefaultsTemplate: ContextDefaults;
  corpus: FixtureCorpusEntry[];
  queries: FixtureQuery[];
}

// --- Stand-in for enrichment/'s Enricher + QueryRewriter ports (see this
// file's header comment: no live LM Studio/Bedrock reachable in this
// sandbox). Fails every call synchronously so the REAL, already-unit-tested
// degrade paths inside indexing/'s ingest pipeline and search/'s Search
// pipeline run for real. ---
const NO_LLM_PROVIDER_CONFIGURED = new Error(
  "golden-set-search-eval: no live LLM provider configured in this environment " +
    "(see this script's header comment) — enrichment/HyDE calls fail by design, " +
    "exercising the pipeline's own real degrade-on-failure paths.",
);

class NoLlmEnrichment implements Enricher, QueryRewriter {
  async enrichChunk(_content: string, _tenantID: string): Promise<ChunkEnrichment> {
    throw NO_LLM_PROVIDER_CONFIGURED;
  }
  async extractPropositions(_content: string, _tenantID: string): Promise<ExtractedProposition[]> {
    throw NO_LLM_PROVIDER_CONFIGURED;
  }
  async summarizeCluster(_chunks: string[], _tenantID: string): Promise<string> {
    throw NO_LLM_PROVIDER_CONFIGURED;
  }
  async extractEntities(_content: string, _tenantID: string): Promise<EntityExtraction> {
    throw NO_LLM_PROVIDER_CONFIGURED;
  }
  async summarizeCommunity(_memberSummaries: string[], _tenantID: string): Promise<string> {
    throw NO_LLM_PROVIDER_CONFIGURED;
  }
  async hypotheticalAnswer(
    _question: string,
    _tenantID: string,
    _opts?: { infer?: boolean },
  ): Promise<HypotheticalAnswerResult> {
    throw NO_LLM_PROVIDER_CONFIGURED;
  }
}

// --- Live-LLM enricher construction (opt-in via GOLDEN_SET_LLM_PROVIDER,
// see this file's header comment). `buildRawChatModel`/`NOOP_TENANT_RESOLVER`/
// `CapturingUsageRecorder` live in ./eval-support.js, shared with
// tools/provider-contract-check.ts (both mirror apps/server/src/main.ts's own
// `selectRawChatModel` + "always wrap in InstrumentedChatModel before
// handing to enrichment/" wiring — main.ts itself can't be imported since
// it's apps/server's composition root, not an importable package). Usage is
// recorded in-memory only; this script never writes to the real llm_usage
// ledger. ---

/** Returns the stand-in unless GOLDEN_SET_LLM_PROVIDER opts into a real,
 * live provider — see this file's header "LIVE LLM (opt-in)" note. */
function buildEnricher(): Enricher & QueryRewriter {
  const provider = process.env.GOLDEN_SET_LLM_PROVIDER;
  if (provider !== "lm-studio" && provider !== "bedrock") {
    return new NoLlmEnrichment();
  }
  const raw = buildRawChatModel(provider);
  console.info(`golden-set-search-eval: LIVE LLM enabled — provider=${provider} model=${raw.model} host=${raw.host}`);
  const recordUsage = new RecordUsage(NOOP_TENANT_RESOLVER, new CapturingUsageRecorder());
  const chatModel = new InstrumentedChatModel(
    raw,
    recordUsage,
    trace.getTracer("golden-set-search-eval"),
    metrics.getMeter("golden-set-search-eval"),
  );
  return new LlmEnricher(chatModel);
}

// --- Metrics -------------------------------------------------------------

interface QueryOutcome {
  id: string;
  query: string;
  precisionAt10: number;
  reciprocalRank: number;
  rankedLabels: string[];
  relevant: string[];
  // WP6: printed per-query so a reader of the recorded artifact can see
  // directly whether SEARCH_INFER_CONTEXT actually inferred anything for a
  // given query, rather than inferring it themselves from the P@10/MRR
  // number alone — this file's own header comment explains why q8-q10
  // always show "fallback"/false in this sandbox (no live LLM).
  inferenceOutcome: string;
  inferenceWidened: boolean;
  // Phase 4 of docs/plans/plan-cross-encoder-reranking.md — printed
  // per-query for the same reason inferenceOutcome/inferenceWidened are:
  // a reader of the recorded artifact can see directly whether stage 4.5
  // actually applied (vs. fell back) for a given query, rather than
  // inferring it from the P@10/MRR number alone, which can't distinguish
  // "reranked but numerically neutral" from "silently fell back" (this is
  // the reproducible evidence a plan-audit found missing 2026-08-13 when
  // this was only ever logged via temporary, uncommitted instrumentation).
  rerankApplied: boolean;
  rerankFallback: boolean;
}

function precisionAt10(rankedLabels: string[], relevant: Set<string>): number {
  const topK = rankedLabels.slice(0, SEARCH_LIMIT);
  const hits = topK.filter((label) => relevant.has(label)).length;
  return hits / SEARCH_LIMIT;
}

function reciprocalRank(rankedLabels: string[], relevant: Set<string>): number {
  const index = rankedLabels.findIndex((label) => relevant.has(label));
  return index === -1 ? 0 : 1 / (index + 1);
}

/** See main()'s "HyDE's timeout budget" comment above this call site for
 * the full rationale — pulled out here purely to de-nest main(). */
export function resolveHydeTimeoutMs(env: {
  GOLDEN_SET_HYDE_TIMEOUT_MS?: string;
  GOLDEN_SET_LLM_PROVIDER?: string;
}): number | undefined {
  if (env.GOLDEN_SET_HYDE_TIMEOUT_MS) {
    return Number(env.GOLDEN_SET_HYDE_TIMEOUT_MS);
  }
  if (env.GOLDEN_SET_LLM_PROVIDER !== undefined) {
    return 60_000;
  }
  return undefined;
}

/** Mirrors reranking.config.ts's loadRerankingConfig blank-string handling
 * (see main()'s call site comment) — a set-but-blank RERANKING_MODEL must
 * fall through to XenovaReranker's own default, not reach it as `""`. */
export function resolveRerankModel(rerankModelEnv: string | undefined): string | undefined {
  return rerankModelEnv === undefined || rerankModelEnv.trim() === "" ? undefined : rerankModelEnv;
}

/** One of "applied" / "fallback" / "disabled" for a single query's report row. */
export function formatRerankStatus(o: Pick<QueryOutcome, "rerankApplied" | "rerankFallback">): string {
  if (o.rerankApplied) {
    return "applied";
  }
  if (o.rerankFallback) {
    return "fallback";
  }
  return "disabled";
}

/** Step 4 of main()'s own numbered comment — seeds fixture.corpus through the
 * public DocumentIngest port, skipping (never aborting) a per-document
 * failure so one bad doc doesn't sink the whole run — see this file's
 * "SKIPPED" doc comment at the original call site for the full rationale. */
async function seedCorpus(
  fixture: Fixture,
  documentIngest: DocumentIngest,
  tenantId: string,
  now: number,
): Promise<{ chunksIndexed: number; docsIndexed: number; skippedDocs: string[] }> {
  let chunksIndexed = 0;
  let docsIndexed = 0;
  const skippedDocs: string[] = [];
  for (const doc of fixture.corpus) {
    const assertedAt = new Date(now - doc.assertedAtDaysAgo * 86_400_000).toISOString();
    try {
      const result = await documentIngest.indexDocument({
        tenantId,
        source: fixture.source,
        sourceID: doc.sourceID,
        sourceUrl: null,
        title: doc.title,
        content: doc.content,
        format: "plaintext" as DocumentFormat,
        assertedAt,
        metadata: {},
        contextDefaults: fixture.contextDefaultsTemplate,
      });
      chunksIndexed += result.chunksIndexed;
      docsIndexed++;
    } catch (error) {
      skippedDocs.push(doc.sourceID);
      console.warn(
        `golden-set-search-eval: SKIPPED document ${doc.sourceID} — ingest failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return { chunksIndexed, docsIndexed, skippedDocs };
}

/** Step 6 of main()'s own numbered comment — runs every fixture query
 * through the real Search pipeline, judging relevance by the corpus's own
 * [[DOC:<sourceID>]] marker (see this file's original call-site comment). */
async function runQueries(
  fixture: Fixture,
  searchUseCase: Search,
  baseQueryContext: QueryContext,
): Promise<QueryOutcome[]> {
  const outcomes: QueryOutcome[] = [];
  for (const q of fixture.queries) {
    const queryContext: QueryContext = {
      ...baseQueryContext,
      ...(q.asOf !== undefined ? { asOf: q.asOf } : {}),
      ...(q.includeExpired !== undefined ? { includeExpired: q.includeExpired } : {}),
      ...(q.components !== undefined ? { components: q.components } : {}),
    };
    const result = await searchUseCase.execute(q.query, queryContext, { limit: SEARCH_LIMIT });
    const rankedLabels = result.results
      .map((r) => r.content.match(MARKER_PATTERN)?.[1])
      .filter((label): label is string => label !== undefined);
    const relevant = new Set(q.relevant);
    outcomes.push({
      id: q.id,
      query: q.query,
      precisionAt10: precisionAt10(rankedLabels, relevant),
      reciprocalRank: reciprocalRank(rankedLabels, relevant),
      rankedLabels,
      relevant: q.relevant,
      inferenceOutcome: result.plan.inference.outcome,
      inferenceWidened: result.plan.inference.widened,
      rerankApplied: result.plan.rerank.applied,
      rerankFallback: result.plan.rerank.fallback,
    });
  }
  return outcomes;
}

/** Step 7 of main()'s own numbered comment — prints the per-query table plus
 * the aggregate precision@10/MRR/rerank summary lines. */
function printReport(outcomes: QueryOutcome[]): void {
  console.info("");
  console.info("query                          P@10    RR      inference          rerank              ranked (top 10, by [[DOC:...]] label)");
  console.info("-----                          ----    --      ---------          ------              --------------------------------------");
  for (const o of outcomes) {
    const inference = `${o.inferenceOutcome}/${o.inferenceWidened ? "widened" : "not-widened"}`;
    const rerank = formatRerankStatus(o);
    console.info(
      `${o.id.padEnd(30)} ${o.precisionAt10.toFixed(2).padEnd(7)} ${o.reciprocalRank.toFixed(2).padEnd(7)} ${inference.padEnd(18)} ${rerank.padEnd(19)} ${o.rankedLabels.join(", ")}`,
    );
  }
  const meanPrecision = outcomes.reduce((sum, o) => sum + o.precisionAt10, 0) / outcomes.length;
  const mrr = outcomes.reduce((sum, o) => sum + o.reciprocalRank, 0) / outcomes.length;
  console.info("");
  console.info(`precision@10 (mean over ${outcomes.length} queries): ${meanPrecision.toFixed(4)}`);
  console.info(`MRR          (mean over ${outcomes.length} queries): ${mrr.toFixed(4)}`);
  const rerankApplied = outcomes.filter((o) => o.rerankApplied).length;
  const rerankFallback = outcomes.filter((o) => o.rerankFallback).length;
  console.info(
    `rerank       (over ${outcomes.length} queries): applied=${rerankApplied} fallback=${rerankFallback} disabled=${
      outcomes.length - rerankApplied - rerankFallback
    }`,
  );
}

// --- Main ------------------------------------------------------------------

async function main(): Promise<number> {
  if (!POSTGRES_DB || !POSTGRES_USER) {
    console.error(
      "golden-set-search-eval: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER " +
        "(POSTGRES_HOST defaults to 'localhost', POSTGRES_PORT defaults to 5432, " +
        "POSTGRES_PASSWORD may be empty depending on server auth config). " +
        "Run `docker compose up -d --wait postgres` and `pnpm run migrate:apply` first.",
    );
    return 1;
  }

  const fixture: Fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf-8"));

  const pool = new Pool({
    host: POSTGRES_HOST,
    port: Number(POSTGRES_PORT),
    database: POSTGRES_DB,
    user: POSTGRES_USER,
    password: POSTGRES_PASSWORD,
    connectionTimeoutMillis: 5_000,
  });
  const pools = { default: pool };

  try {
    // 1. Tenant — through tenancy/'s own public ProvisionTenant use case
    // (rule-testing rule 8), one fresh tenant per run so re-running this
    // script never collides with a previous run's rows.
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const tenantProvisioner = new PgTenantProvisioner(pool);
    const provisionTenant = new ProvisionTenant({ tenantProvisioner });
    const runID = randomUUID().slice(0, 8);
    const provisioned = await provisionTenant.execute({
      key: `golden-set-eval-${runID}`,
      name: `Golden-set eval run ${runID}`,
    });
    const tenantId = provisioned.tenant.id;
    console.info(`golden-set-search-eval: provisioned tenant ${tenantId} (key golden-set-eval-${runID})`);

    // 2. embedding/'s real local adapter (ADR 0001; the same class
    // apps/server/src/main.ts constructs).
    const embedder: Embedder = new XenovaEmbedder();
    const tokenCounter = await XenovaTokenCounter.create();
    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);

    // 3. indexing/'s real Postgres adapters + the connector-facing
    // DocumentIngest port (DocumentIngestService — the PUBLIC ingestion
    // path every real connector uses).
    const documentStore = new PgDocumentStore(pools, tenantResolver);
    const graphStore: GraphStore = new AgeGraphStore(pools, tenantResolver);
    const enricher = buildEnricher();
    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker,
      enricher,
      embedder,
      tenantResolver,
      documentStore,
      graphStore,
    });

    // 4. Seed the corpus. `documentIngest.indexDocument` is documented
    // (IndexDocument.execute's doc comment) to throw PASSTHROUGH on a
    // `graphStore.upsertEntities` failure — deliberately, not an enrichment
    // degrade case. With a live LLM (GOLDEN_SET_LLM_PROVIDER set) this can
    // genuinely fire: a real model occasionally emits a Layer 4 relationship
    // referencing an entity name/type it didn't also include in that same
    // call's own entities list, which AgeGraphStore correctly refuses to
    // write (UnresolvableEntityReferenceError) rather than store a broken
    // graph edge. This eval script's own job is producing a precision@10/MRR
    // number, not exercising that specific consistency-error path, so a
    // per-document failure here is logged and skipped rather than aborting
    // the whole run — every skip is named in the summary so it's never
    // silent (this file's own "no silent caps" standard). Not a production
    // behavior change: IndexDocument.execute's passthrough-throw contract is
    // untouched.
    const now = Date.now();
    const { chunksIndexed, docsIndexed, skippedDocs } = await seedCorpus(fixture, documentIngest, tenantId, now);
    console.info(
      `golden-set-search-eval: seeded ${docsIndexed}/${fixture.corpus.length} documents (${chunksIndexed} chunks) through DocumentIngest` +
        (skippedDocs.length > 0 ? ` — SKIPPED: ${skippedDocs.join(", ")}` : ""),
    );

    // 5. search/'s real Search pipeline. WP6: SEARCH_INFER_CONTEXT (env),
    // mirroring the real app's own flag name (apps/server/src/config/
    // search.config.ts, Assumption A6) — off by default (this script's own
    // "before" run), on when the caller sets it (the "after" run WP6 asks
    // for). This is search/-side consumption only (architecture rule 13);
    // no enrichment/-side change.
    const inferQueryContext = process.env.SEARCH_INFER_CONTEXT === "true";
    const indexQuery: IndexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
    const rankingWeights = buildRankingWeightsFromEnv();
    const rankingPolicy = new RankingPolicy(rankingWeights);
    // `Search`'s HyDE timeout defaults to a 2s draft budget (search/app/
    // timeout.ts, HYDE_TIMEOUT_MS) sized for a managed/API-speed provider —
    // a local CPU-bound LM Studio model (this script's live-LLM path) can
    // take 20-40s per call (see tools/provider-contract-check.ts's own
    // recorded timings), which would abort inside the 2s budget on every
    // call and always report inferenceOutcome "fallback", producing no real
    // evidence of D3's ranking effect. Widened ONLY when a live LLM is
    // actually wired (GOLDEN_SET_HYDE_TIMEOUT_MS overrides further) — a
    // reader running this script's default (no live LLM) sees the
    // production default unchanged.
    const hydeTimeoutMs = resolveHydeTimeoutMs({
      GOLDEN_SET_HYDE_TIMEOUT_MS: process.env.GOLDEN_SET_HYDE_TIMEOUT_MS,
      GOLDEN_SET_LLM_PROVIDER: process.env.GOLDEN_SET_LLM_PROVIDER,
    });
    // Phase 4 of docs/plans/plan-cross-encoder-reranking.md — "Re-run Phase
    // 1's golden-set harness with SEARCH_RERANK_ENABLED=true". Mirrors
    // apps/server/src/bootstrap/reranker.ts's buildReranker wiring exactly —
    // XenovaReranker wrapped in BoundedConcurrencyReranker wrapped OUTSIDE in
    // MemoizingReranker (same classes, constructed the same lazy-loaded way)
    // — not just the inner two decorators (this harness previously omitted
    // the MemoizingReranker wrap, so it never exercised the cache-hit path
    // production serves on every cursor-continuation page, understating
    // rerank latency relative to what's actually deployed; code-review
    // finding, fixed 2026-08-13). Same mirror-not-import convention as
    // buildRankingWeightsFromEnv above — apps/server is not an importable
    // package (tools/eval-support.ts's own header comment). `rerankEnabled`
    // uses the SAME `enabledUnlessLiterallyFalse` convention search.config.ts
    // shipped default-on since Phase 4 (2026-08-13) — an unset env var here
    // now reproduces production's actual default, not a stale default-off
    // idiom this harness would otherwise be the last place still using
    // (plan-audit finding, fixed 2026-08-13). `rerankTopN`/`rerankTimeoutMs`/
    // `rerankMaxConcurrent` all use `positiveIntegerOrUndefined`, mirroring
    // search.config.ts's/reranking.config.ts's `parseOptionalPositiveInteger`
    // validation for these SAME three env vars exactly — this harness
    // previously used the permissive `numberOrUndefined` here, so a typo'd
    // negative/zero value produced a silently-wrong golden-set run instead of
    // the fail-fast error production gives (code-review finding, fixed
    // 2026-08-13). `rerankMaxConcurrent` is wired into a
    // `BoundedConcurrencyReranker` wrapping the raw `XenovaReranker` — same
    // main.ts convention, not a dead `Search`-constructor spread: `SearchDeps`
    // has no `rerankMaxConcurrent` field at all (the cap belongs to the
    // `Reranker` port, per architecture rule 8/14 — search/app's own
    // `Search` class never held this state, even before the decorator
    // existed), so passing it there was silently dropped by the object
    // spread and this harness ran fully unbounded while its own log line
    // claimed the cap was applied (plan-audit finding, fixed 2026-08-13).
    const rerankEnabled = enabledUnlessLiterallyFalse(process.env.SEARCH_RERANK_ENABLED);
    const rerankTopN = positiveIntegerOrUndefined(process.env.SEARCH_RERANK_TOP_N, "SEARCH_RERANK_TOP_N");
    const rerankTimeoutMs = positiveIntegerOrUndefined(
      process.env.SEARCH_RERANK_TIMEOUT_MS,
      "SEARCH_RERANK_TIMEOUT_MS",
    );
    const rerankMaxConcurrent = positiveIntegerOrUndefined(
      process.env.RERANKING_MAX_CONCURRENT,
      "RERANKING_MAX_CONCURRENT",
    );
    // Blank falls through to `undefined`, mirroring reranking.config.ts's
    // `loadRerankingConfig` exactly (code-review finding, fixed
    // 2026-08-13): this harness previously passed `process.env.RERANKING_MODEL`
    // straight through, so a set-but-blank value (a plausible Doppler/env
    // misconfiguration) reached `XenovaReranker`'s constructor as a literal
    // `""` model id — its own default-parameter fallback only triggers on
    // `undefined`, not `""` — silently breaking every `scorePairs` call and
    // making a genuinely broken config look like "reranking made no
    // difference" in the precision@10/MRR output instead of a fail-loud
    // config error.
    const rerankModel = resolveRerankModel(process.env.RERANKING_MODEL);
    const reranker: Reranker = new MemoizingReranker(
      new BoundedConcurrencyReranker(new XenovaReranker(rerankModel), rerankMaxConcurrent),
    );
    const searchUseCase = new Search({
      embedder,
      queryRewriter: enricher,
      indexQuery,
      queryPlanner,
      rankingPolicy,
      inferQueryContext,
      reranker,
      rerankEnabled,
      ...(rerankTopN !== undefined ? { rerankTopN } : {}),
      ...(rerankTimeoutMs !== undefined ? { rerankTimeoutMs } : {}),
      ...(hydeTimeoutMs !== undefined ? { hydeTimeoutMs } : {}),
    });
    console.info(
      `golden-set-search-eval: SEARCH_INFER_CONTEXT=${inferQueryContext}` +
        (hydeTimeoutMs !== undefined ? ` hydeTimeoutMs=${hydeTimeoutMs}` : ""),
    );
    console.info(
      `golden-set-search-eval: SEARCH_RERANK_ENABLED=${rerankEnabled} model=${reranker.model}` +
        (rerankTopN !== undefined ? ` rerankTopN=${rerankTopN}` : "") +
        (rerankTimeoutMs !== undefined ? ` rerankTimeoutMs=${rerankTimeoutMs}` : "") +
        (rerankMaxConcurrent !== undefined ? ` rerankMaxConcurrent=${rerankMaxConcurrent}` : ""),
    );
    const rankingOverridesApplied = Object.keys(process.env).filter((key) => key.startsWith("SEARCH_RANKING_"));
    console.info(
      rankingOverridesApplied.length > 0
        ? `golden-set-search-eval: ranking weights — overrides applied via ${rankingOverridesApplied.join(", ")}`
        : "golden-set-search-eval: ranking weights — DEFAULT_RANKING_WEIGHTS (no SEARCH_RANKING_* overrides set)",
    );

    const baseQueryContext: QueryContext = {
      tenantId,
      asOf: new Date(now).toISOString(),
      accessLevel: "internal",
      includeSuperseded: false,
      includeExpired: false,
    };

    // 6. Run every golden query, judging relevance by the corpus's own
    // [[DOC:<sourceID>]] marker embedded verbatim in each seeded document's
    // content — ScoredResult.content carries the chunk's real content
    // straight through the pipeline (spec-search.md decision 16), so this
    // needs no extra port round-trip to resolve "which known document did
    // this hit come from".
    //
    // WP6: per-query overrides (asOf/includeExpired/components) apply onto
    // the shared base context — the seasonal/component/history queries
    // (q8-q10) use these; every pre-existing query is unaffected (no
    // overrides set, byte-identical to WP2's own behavior).
    const outcomes = await runQueries(fixture, searchUseCase, baseQueryContext);

    // 7. Report.
    printReport(outcomes);

    return 0;
  } finally {
    await pool.end();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("golden-set-search-eval: unexpected failure", error);
  process.exitCode = 1;
}
