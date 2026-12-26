// WP2 minimal golden-set harness (docs/plans/plan-context-intelligence.md
// WP2 — "Minimal golden-set harness"; spec-search.md "Success metrics":
// "a small golden query set ... scored on precision@10/MRR ... run against
// it before and after any change to [ranking] defaults"). An EVALUATION
// ARTIFACT run by CI as a non-gating report job (ci.yml's `retrieval-eval`
// job) and manually as a PR artifact, per spec-search.md's amended Success
// metrics section ("Evaluation posture — the manual artifact is widened,
// not abolished"; mirrors WP2's own Tests subsection: "the harness script
// itself is exercised by running it").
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
// Workstream 2 extension (docs/plans/plan-workstream-2.md Phase 2 —
// "Metric functions + harness upgrade (recall@k, NDCG, JSON output, gate
// mode)"): per-query recall@10/NDCG@10 columns and wall-clock latency around
// each `Search.execute` (p50/p95 printed) join precision@10/MRR; aggregate
// rows print per `category` (a new optional per-query fixture field — unset
// on every legacy-fixture query, so the default run's rows are unchanged).
// The metric functions themselves live in search/'s domain
// (packages/search/src/domain/retrieval-metrics.ts, exported from
// @knowhow/search) — this file's local precisionAt10/reciprocalRank copies
// were DELETED in favor of those imports, a numerically identical verbatim
// move (one definition of each metric, not two). New CLI flags (all
// optional; with none set the run is exactly today's, plus the new columns):
//   --corpus <path>   corpus file `{ source, contextDefaultsTemplate,
//                     documents: [{ sourceID, title, assertedAtDaysAgo,
//                     content }] }` — replaces the legacy fixture's corpus
//                     half. Corpus-file documents are marker-FREE by
//                     convention: the `[[DOC:<sourceID>]]` judgment marker
//                     is appended at seed time (plan-workstream-2.md
//                     Assumptions) iff the content does not already contain
//                     one — the legacy fixture carries its markers inline,
//                     so its seeding is byte-identical to before.
//   --queries <path>  queries file `{ queries: [FixtureQuery...] }` —
//                     replaces the legacy fixture's query half (extended
//                     FixtureQuery fields: id/query/relevant/category/note/
//                     asOf/includeExpired/components). The two flags
//                     compose independently — whichever half a flag provides
//                     wins, the legacy fixture supplies the rest.
//   --json <path>     write the full machine-readable report (parent
//                     directory created) — the EXACT contract the CI
//                     artifact upload consumes:
//                       { aggregates: { precisionAt10, mrr, recallAt10,
//                         ndcgAt10 },
//                         queries: [{ id, precisionAt10, reciprocalRank,
//                           recallAt10, ndcgAt10, latencyMs, rankedLabels,
//                           relevant }],
//                         environment: { corpusPath, queriesPath,
//                           rankingOverrides, rerankEnabled, rerankerModel,
//                           inferQueryContext, labelingAdjudication?,
//                           tenantId, durationMs } }
//                     corpusPath/queriesPath are ALWAYS recorded (the resolved
//                     default is tools/fixtures/golden-set.json when the
//                     corresponding flag was not passed) so every artifact
//                     identifies the fixture it ran, per plan-workstream-2.md
//                     Phase 2's environment contract ("fixture name, ...");
//                     rerankerModel is the pinned model id read off the wired
//                     Reranker port. labelingAdjudication (plan Phase 3: "the
//                     JSON artifact records the labeling adjudication") is
//                     present only when the run's queries fixture carries an
//                     `adjudication` record ({ queriesInspected, labelsChanged
//                     } — the recorded labeling pass over that fixture); the
//                     legacy fixture predates the protocol and carries none.
//                     Written only on a COMPLETED run — a crashed run has no
//                     aggregate numbers to record, and its non-zero exit must
//                     not be softened by a plausible-looking artifact.
//                     durationMs measures the whole run with Date.now().
//   --gate            read tools/fixtures/golden-set-baseline.json
//                     (aggregate metric -> { value, tolerance }) and exit 2
//                     when any baselined aggregate regresses beyond its
//                     tolerance (actual < value - tolerance; exactly at the
//                     edge still passes), 0 otherwise; every breached metric
//                     is named on stderr. The baseline file itself is NOT
//                     created in this phase (plan Phase 2) — running --gate
//                     without one fails as a genuine execution error (exit
//                     1). Without --gate the exit semantics stay exactly as
//                     the paragraph at the bottom of this header describes:
//                     non-zero only on execution failure, never on the
//                     metric values.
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
// STDERR BUDGET (2026-10-11, full-corpus run fix): with the no-live-LLM
// stand-in, EVERY chunk's three enrichment calls fail by design (see "LIVE
// LLM" above), and indexing's ingest pipeline console.errors each failure
// individually (packages/indexing/src/app/ingest-pipeline.ts
// logEnrichmentFailure — production behavior, deliberately untouched here).
// Over the Phase 3 corpus as regenerated 2026-10-11 (79 docs / 364 chunks)
// that is 1092 events of byte-identical stderr (~500 bytes each, ~546KB) —
// the eval runner's stderr capture cap (262144 bytes) fails the harness step
// AFTER the run has already completed and written its --json artifact
// (measured 2026-10-11 on the original 87-doc fixture: 1149 events / ~573KB,
// exit 0, report written, step still failed on stderr size). During seeding,
// and ONLY when
// the stand-in is wired (a live-LLM run's enrichment failures are real
// signals and stay per-event), these expected events are COUNTED per layer
// and summarized in one stdout line instead (summarizeEnrichmentDegrades
// below): the degrade path still runs for real — only the per-event echo is
// replaced by its count, every unmatched console.error passes through
// verbatim, and the wrapper restores console.error in a finally block.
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
//   4. Prints precision@10/MRR/recall@10/NDCG@10, per query and aggregated
//      (plus per-query latency p50/p95 and per-category rows — Workstream 2
//      Phase 2), and can emit the whole report as a --json artifact and gate
//      it against a checked-in baseline with --gate (see the Workstream 2
//      block above).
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
// With the Workstream 2 flags (example paths — the Phase 3 corpus/queries
// fixtures themselves land in a later phase of plan-workstream-2.md):
//   pnpm run eval:golden-set -- --corpus tools/fixtures/golden-set-corpus.json \
//     --queries tools/fixtures/golden-set-queries.json \
//     --json out/golden-set-report.json
//
// (POSTGRES_HOST/POSTGRES_PORT default to localhost/5432, same as
// apps/server/src/tooling/run-migrations-cli.ts.)
//
// Exits non-zero only on a genuine execution failure (DB unreachable,
// ingestion error, etc.) — the precision@10/MRR numbers themselves are never
// a pass/fail gate here (spec-search.md: this is a tuning instrument, not a
// CI assertion) UNLESS --gate is passed, which adds exactly that opt-in mode
// (exit 2 on a baseline regression — see the Workstream 2 block above) and
// leaves today's default unchanged.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { metrics, trace } from "@opentelemetry/api";
import { Pool } from "pg";

import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, SET_LOCAL_TENANT_ID_SQL, type TenantResolver } from "@knowhow/tenancy";
import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import type {
  ChunkEnrichment,
  EntityExtraction,
  Enricher,
  ExtractedProposition,
  HypotheticalAnswerResult,
  QueryRewriter,
} from "@knowhow/enrichment";
import { LlmEnricher, MAX_QUERY_REWRITES } from "@knowhow/enrichment";
import { InstrumentedChatModel } from "@knowhow/llm-provider";
import { RecordUsage } from "@knowhow/llm-usage";
import {
  AgeGraphStore,
  BuildRaptorTree,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  parseIterativeScan,
  resolveEfSearch,
  PgRaptorStore,
  UmapGmmClusterEngine,
  type ContextDefaults,
  type DocumentFormat,
  type DocumentIngest,
  type GraphStore,
  type IndexQuery,
  type IterativeScanMode,
} from "@knowhow/indexing";
import {
  abstentionSweep,
  ndcgAtK,
  precisionAtK,
  buildSearchSourceTypes,
  GetRef,
  QueryPlanner,
  RankingPolicy,
  recallAtK,
  reciprocalRank,
  RuleBasedClassifier,
  Search,
  type AbstentionAtFloor,
  type EvidenceAssessment,
  type QueryContext,
  type SearchDeps,
} from "@knowhow/search";
import { BoundedConcurrencyReranker, MemoizingReranker, XenovaReranker, type Reranker } from "@knowhow/reranking";

import assertSafeTestPostgres from "./assert-safe-test-postgres.js";
import { buildRawChatModel, CapturingUsageRecorder, enabledUnlessLiterallyFalse, NOOP_TENANT_RESOLVER } from "./eval-support.js";
import { buildRankingWeightsFromEnv, positiveIntegerOrUndefined } from "./ranking-weights-from-env.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(CURRENT_DIR, "fixtures", "golden-set.json");
// Repo-relative display form of FIXTURE_PATH — the fixture identity a --json
// artifact records for a run that did not pass --corpus/--queries (the
// legacy fixture supplies whichever half a flag did not). A literal, not
// path.relative(REPO_ROOT, ...): the artifact must not depend on the
// process's cwd at run time.
const LEGACY_FIXTURE_DISPLAY_PATH = "tools/fixtures/golden-set.json";
// Workstream 2 Phase 2: --gate reads this fixed checked-in path (plan
// Open question 4's recommendation — a reviewable baseline, not
// "latest main run" artifacts). The file itself is NOT created in this
// phase; --gate against a missing baseline fails as a genuine execution
// error, never as a silent pass.
const BASELINE_PATH = path.join(CURRENT_DIR, "fixtures", "golden-set-baseline.json");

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

export interface FixtureQuery {
  id: string;
  query: string;
  relevant: string[];
  note?: string;
  // Workstream 2 extension (docs/plans/plan-workstream-2.md Phase 2,
  // additive — Phase 3 populates it): optional category stratum label.
  // Aggregate rows print per category (first-appearance order); queries
  // without one are excluded from category rows, never folded into a
  // synthetic bucket. Unset on every legacy-fixture query, so the default
  // run prints none.
  category?: string;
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

export interface Fixture {
  source: string;
  contextDefaultsTemplate: ContextDefaults;
  corpus: FixtureCorpusEntry[];
  queries: FixtureQuery[];
  /** Workstream 2 Phase 3 — the queries' recorded labeling-adjudication pass
   *  (plan-workstream-2.md: "record the adjudication pass (query count
   *  inspected, labels changed) in the JSON artifact's environment record").
   *  Optional: the legacy fixture predates the protocol and carries none, so
   *  legacy runs simply omit the record from the artifact. The adjudication is
   *  a property of the labeling pass that produced the fixture — the harness
   *  carries it through, it does not compute it. */
  adjudication?: LabelingAdjudication;
}

/** The recorded labeling-adjudication pass over a queries fixture
 *  (plan-workstream-2.md Phase 3 labeling protocol): how many queries were
 *  inspected, and how many relevance labels the pass changed. Exactly these
 *  two fields — the plan names no more, and the artifact's environment record
 *  carries the record verbatim. */
export interface LabelingAdjudication {
  queriesInspected: number;
  labelsChanged: number;
}

// Workstream 2 Phase 2 — the --corpus file shape (marker-FREE documents; the
// harness appends [[DOC:<sourceID>]] at seed time, see withDocMarker). Its
// `source`/`contextDefaultsTemplate` replace the legacy fixture's own, so a
// corpus file is self-contained for seeding.
export interface CorpusFile {
  source: string;
  contextDefaultsTemplate: ContextDefaults;
  documents: FixtureCorpusEntry[];
}

// Workstream 2 Phase 2 — the --queries file shape: just the query half,
// with the full extended FixtureQuery fields available (plus the optional
// Phase 3 adjudication record, carried into the artifact's environment).
export interface QueriesFile {
  queries: FixtureQuery[];
  adjudication?: LabelingAdjudication;
}

// --- CLI arguments (Workstream 2 Phase 2) --------------------------------

export interface HarnessArgs {
  corpusPath?: string;
  queriesPath?: string;
  jsonPath?: string;
  gate: boolean;
  /** Workstream 4 Phase 4 (spec A4): seed Layer 3, then run the queries twice
   * over the same seeded tenant, aggregates off then on. */
  paired?: true;
}

/** Parses the harness's CLI arguments (process.argv.slice(2)). Values are
 * space-separated (`--corpus <path>`) and `--gate` is a bare boolean flag;
 * ANY unrecognized argument throws — a typo'd flag must fail the run loudly,
 * never silently run with defaults that look like the requested mode (this
 * file's "no silent caps" standard). */
export function parseHarnessArgs(args: readonly string[]): HarnessArgs {
  const parsed: HarnessArgs = { gate: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const valueFlag = arg === "--corpus" || arg === "--queries" || arg === "--json" ? arg : undefined;
    if (valueFlag !== undefined) {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error(`${valueFlag} requires a path argument`);
      }
      if (valueFlag === "--corpus") {
        parsed.corpusPath = value;
      } else if (valueFlag === "--queries") {
        parsed.queriesPath = value;
      } else {
        parsed.jsonPath = value;
      }
      i++;
      continue;
    }
    if (arg === "--gate") {
      parsed.gate = true;
      continue;
    }
    if (arg === "--paired") {
      parsed.paired = true;
      continue;
    }
    throw new Error(
      `unrecognized argument "${arg}" (supported: --corpus <path>, --queries <path>, --json <path>, --gate, --paired)`,
    );
  }
  return parsed;
}

/** Composes the run's effective fixture from the always-loaded legacy
 * single-file fixture plus the optional --corpus/--queries overrides: each
 * flag replaces ITS half only (a corpus file brings its own
 * source/contextDefaultsTemplate/documents; a queries file its queries — and
 * its adjudication record, the adjudication being a property of the query
 * half), so the two flags compose independently and the legacy default keeps
 * working unchanged with neither set. */
export function composeFixture(legacy: Fixture, corpus?: CorpusFile, queries?: QueriesFile): Fixture {
  return {
    source: corpus?.source ?? legacy.source,
    contextDefaultsTemplate: corpus?.contextDefaultsTemplate ?? legacy.contextDefaultsTemplate,
    corpus: corpus?.documents ?? legacy.corpus,
    queries: queries?.queries ?? legacy.queries,
    ...(queries?.adjudication !== undefined || legacy.adjudication !== undefined
      ? { adjudication: queries?.adjudication ?? legacy.adjudication }
      : {}),
  };
}

const SOURCE_ID_PATTERN = /^[a-z0-9-]+$/;

/** Appends a document's own `[[DOC:<sourceID>]]` judgment marker to its
 * content at seed time (docs/plans/plan-workstream-2.md Assumptions: markers
 * are appended by the harness, not embedded in checked-in corpus fixtures,
 * so corpus files stay byte-faithful to their real sources) — UNLESS the
 * content already contains a marker, in which case it is returned unchanged:
 * the legacy fixture carries its markers inline, and a doubled marker would
 * make the FIRST match win the label judgment, silently mislabeling a
 * document as its neighbor. sourceID must match MARKER_PATTERN's own
 * [a-z0-9-] alphabet — anything else would append a marker the eval can
 * never match, i.e. a document that silently scores 0 on every query
 * forever; thrown, not seeded (no silently-wrong signal). */
export function withDocMarker(content: string, sourceID: string): string {
  if (!SOURCE_ID_PATTERN.test(sourceID)) {
    throw new Error(
      `withDocMarker: sourceID "${sourceID}" does not match ${SOURCE_ID_PATTERN} — an appended [[DOC:...]] marker would never match MARKER_PATTERN`,
    );
  }
  if (MARKER_PATTERN.test(content)) {
    return content;
  }
  return `${content}\n\n[[DOC:${sourceID}]]`;
}

// --- Expected-degrade log summarization (see header "STDERR BUDGET") ------
//
// The no-live-LLM stand-in makes every chunk's three enrichment calls fail
// by design; the pipeline logs each failure individually. These helpers let
// seeding COUNT those expected events (one summary line) instead of echoing
// ~500 bytes of identical JSON per chunk over a 383-chunk corpus.

/** The three ingest-pipeline layers whose per-chunk failures are both
 * expected under the stand-in and logged per event by the pipeline
 * (ingest-pipeline.ts logEnrichmentFailure's call sites). */
export type EnrichmentLayer = "enrichChunk" | "extractPropositions" | "extractEntities";

export const ENRICHMENT_LAYERS: readonly EnrichmentLayer[] = [
  "enrichChunk",
  "extractPropositions",
  "extractEntities",
];

/** Matches the ingest pipeline's enrichment-degrade log FIRST argument
 * (ingest-pipeline.ts logEnrichmentFailure's exact
 * `indexing: ${layer} enrichment failed` template) and returns its layer.
 * Null for anything else — only these three known-by-design prefixes are
 * ever summarized; every other console.error passes through verbatim. */
export function enrichmentDegradeLayer(logFirstArg: unknown): EnrichmentLayer | null {
  if (typeof logFirstArg !== "string") {
    return null;
  }
  const match = /^indexing: (enrichChunk|extractPropositions|extractEntities) enrichment failed$/.exec(logFirstArg);
  return match === null ? null : (match[1] as EnrichmentLayer);
}

/** Runs `run` with the pipeline's expected enrichment-degrade logs COUNTED
 * per layer (a per-event echo of 1149 identical events / ~573KB overflowed
 * the eval runner's 262144-byte stderr capture cap on 2026-10-11 — see
 * header "STDERR BUDGET") instead of emitted. `enabled` is false for a
 * live-LLM run, whose enrichment failures are real, unexpected signals that
 * must stay per-event. The interception matches ONLY
 * enrichmentDegradeLayer's three exact prefixes — anything else goes to the
 * original console.error untouched (skipped-document warnings use
 * console.warn and are unaffected) — and console.error is restored in a
 * finally block, including on a throwing `run`. */
export async function summarizeEnrichmentDegrades<T>(
  enabled: boolean,
  run: () => Promise<T>,
): Promise<{ result: T; degrades: ReadonlyMap<EnrichmentLayer, number> }> {
  if (!enabled) {
    return { result: await run(), degrades: new Map() };
  }
  const degrades = new Map<EnrichmentLayer, number>();
  const originalError = console.error;
  console.error = (...args: unknown[]): void => {
    const layer = enrichmentDegradeLayer(args[0]);
    if (layer !== null) {
      degrades.set(layer, (degrades.get(layer) ?? 0) + 1);
      return;
    }
    originalError(...args);
  };
  try {
    return { result: await run(), degrades };
  } finally {
    console.error = originalError;
  }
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

/** Returns the stand-in (with `liveLlm: false`) unless GOLDEN_SET_LLM_PROVIDER
 * opts into a real, live provider — see this file's header "LIVE LLM (opt-in)"
 * note. `liveLlm` also gates the seeding-time degrade summarization (header
 * "STDERR BUDGET"): a stand-in run's enrichment failures are the designed
 * baseline and get counted; a live run's are real signals that stay
 * per-event. */
export function buildEnricher(): { enricher: Enricher & QueryRewriter; liveLlm: boolean } {
  const provider = process.env.GOLDEN_SET_LLM_PROVIDER;
  if (provider !== "lm-studio" && provider !== "bedrock") {
    return { enricher: new NoLlmEnrichment(), liveLlm: false };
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
  return { enricher: new LlmEnricher(chatModel), liveLlm: true };
}

// --- Metrics -------------------------------------------------------------

export interface QueryOutcome {
  id: string;
  query: string;
  // Workstream 2 Phase 2: the fixture query's optional category, carried so
  // printReport's per-category aggregate rows don't need the fixture passed
  // alongside the outcomes. Undefined for legacy-fixture queries.
  category?: string;
  precisionAt10: number;
  reciprocalRank: number;
  // Workstream 2 Phase 2: computed by @knowhow/search's
  // domain/retrieval-metrics exports — the same definitions workstreams 3-7
  // will import (the local precisionAt10/reciprocalRank copies this file
  // used to carry were deleted in favor of those imports).
  recallAt10: number;
  ndcgAt10: number;
  // Workstream 2 Phase 2: wall-clock around this query's `Search.execute`
  // (Date.now()), the free signal plan-workstream-2.md names for W5/W6 —
  // explicitly non-gating. Recorded per query in the --json artifact and
  // summarized as p50/p95 in the printed report.
  latencyMs: number;
  rankedLabels: string[];
  relevant: string[];
  // plan-workstream-6.md Phase 1a: `result.plan.route` once Phase 2 lands;
  // undefined before that.
  route?: string;
  /** plan-workstream-6.md D4: per-row winning arm (multi-arm runs only). */
  rowArms?: number[];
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
  // plan-rag-gaps-2026-12.md Phase 4a: best in-window PRE-policy score the evidence observer saw (the dense cosine on the
  // dense path); undefined when the query returned nothing. Feeds the abstention sweep only, never a ranking metric.
  topScore?: number;
  // Workstream 4 Phase 4: the top-10 hits' source type and judged document
  // label, in rank order (print/extras only; not part of the per-query JSON
  // contract). Optional so pre-W4 outcome literals stay valid.
  hits?: JudgedHit[];
}

/** One ranked result after judgment: its source type and the DOCUMENT label
 * it is credited to (an aggregate hit's label comes from its members, A5).
 * `label` is undefined when the hit could not be resolved to any labeled
 * document (such a hit never counts as relevant and never enters
 * rankedLabels). */
export interface JudgedHit {
  sourceType: string;
  label?: string;
}

/** plan-rag-gaps-2026-12.md Phase 4a: the fixture category whose queries have no relevant document. */
export const UNANSWERABLE_CATEGORY = "unanswerable";

/** Everything except the unanswerable slice: the population every ranking metric, per-category row and gate is computed over. */
export function answerableOutcomes<T extends { category?: string }>(outcomes: readonly T[]): T[] {
  return outcomes.filter((o) => o.category !== UNANSWERABLE_CATEGORY);
}

export interface AggregateMetrics {
  precisionAt10: number;
  mrr: number;
  recallAt10: number;
  ndcgAt10: number;
}

/** Means over the run's per-query outcomes — the one aggregation the printed
 * report, the --json artifact's `aggregates` block, and --gate's comparison
 * all share, so the three can never disagree about what "the aggregate" is.
 * Mirrors the inline reduces this file printed before Phase 2 (precision@10
 * and MRR byte-identical); an empty outcome list yields NaN means, which
 * main() refuses to reach by rejecting a zero-query fixture up front. */
export function aggregateMetrics(allOutcomes: readonly QueryOutcome[]): AggregateMetrics {
  // INV-E1: unanswerable queries have an empty relevant set, so every ranking metric is 0 for them by construction; they are
  // scored by the abstention report instead and never enter a ranking aggregate or a gate.
  const outcomes = answerableOutcomes(allOutcomes);
  const count = outcomes.length;
  const sum = (pick: (o: QueryOutcome) => number): number => outcomes.reduce((total, o) => total + pick(o), 0);
  return {
    precisionAt10: sum((o) => o.precisionAt10) / count,
    mrr: sum((o) => o.reciprocalRank) / count,
    recallAt10: sum((o) => o.recallAt10) / count,
    ndcgAt10: sum((o) => o.ndcgAt10) / count,
  };
}

export interface CategoryAggregate extends AggregateMetrics {
  category: string;
  queries: number;
}

/** One aggregate row per distinct `category` among the outcomes, in
 * first-appearance order (deterministic given the fixture's query order —
 * the same determinism standard RankingPolicy's total order holds).
 * Queries without a category (every legacy-fixture query) are excluded, not
 * folded into a synthetic bucket. */
export function aggregateByCategory(outcomes: readonly QueryOutcome[]): CategoryAggregate[] {
  const byCategory = new Map<string, QueryOutcome[]>();
  for (const outcome of outcomes) {
    if (outcome.category === undefined || outcome.category === UNANSWERABLE_CATEGORY) {
      continue;
    }
    const bucket = byCategory.get(outcome.category);
    if (bucket === undefined) {
      byCategory.set(outcome.category, [outcome]);
    } else {
      bucket.push(outcome);
    }
  }
  return [...byCategory.entries()].map(([category, bucket]) => ({
    category,
    ...aggregateMetrics(bucket),
    queries: bucket.length,
  }));
}

/** Nearest-rank percentile of a non-empty sample: the value at rank
 * ceil(p/100 × n) of the ascending sort (1-based). Chosen over linear
 * interpolation because the printed number is explainable from the sample
 * alone (an actual observed latency, not a blend) and trivially
 * deterministic. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new Error("percentile: values must not be empty");
  }
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new Error(`percentile: p (${p}) must be a finite number in (0, 100]`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(Math.ceil((p / 100) * sorted.length), sorted.length);
  return sorted[rank - 1]!;
}

// --- JSON artifact + gate mode (Workstream 2 Phase 2) ---------------------
//
// The --json contract below is EXACT because the CI artifact upload (plan
// Phase 4) and the future admin inspection surface both consume it
// programmatically: the top-level keys, both nested records' key sets, and
// the aggregates' four metric names are exactly these — no more, no less.
// Per-query inference/rerank details stay print-only (they're this file's
// own diagnostic columns, not part of the contract).

export interface JsonQueryRecord {
  id: string;
  precisionAt10: number;
  reciprocalRank: number;
  recallAt10: number;
  ndcgAt10: number;
  latencyMs: number;
  rankedLabels: string[];
  relevant: string[];
  /** plan-workstream-6.md Phase 1a: the query's computed route, present only
   * when the run's `result.plan` carries one (Phase 2 onward). Absent keeps
   * a routing-unaware artifact byte-identical. */
  route?: string;
  rowArms?: number[];
}

export interface JsonReportEnvironment {
  // Always present: the flag value when passed, otherwise the resolved
  // default (tools/fixtures/golden-set.json — the legacy fixture supplies
  // whichever half a flag did not). Every artifact identifies the fixture it
  // ran, per plan-workstream-2.md Phase 2's environment contract ("fixture
  // name, ...") — a no-flag legacy run's artifact previously had no fixture
  // identity at all.
  corpusPath: string;
  queriesPath: string;
  rankingOverrides: string[];
  rerankEnabled: boolean;
  // The pinned model id read off the wired Reranker port (reranker.model) —
  // the same value the run's own log line prints, resolving the
  // RERANKING_MODEL override or XenovaReranker's default. Plan Phase 2's
  // environment contract names it ("reranker model"); it was previously
  // print-only.
  rerankerModel: string;
  inferQueryContext: boolean;
  /** plan-workstream-6.md Phase 1a: recorded only when non-default so a run
   * with both knobs unset emits the artifact it always did. */
  adaptiveRouting?: boolean;
  multiQuery?: number;
  multiQueryContinuationMax?: number;
  // The run fixture's recorded labeling-adjudication pass (plan Phase 3:
  // "its JSON artifact records the labeling adjudication"). Present only when
  // the fixture carries one (JSON.stringify drops undefined, and the object
  // below is built without the key at all) — the legacy fixture predates the
  // protocol.
  labelingAdjudication?: LabelingAdjudication;
  tenantId: string;
  durationMs: number;
}

export interface JsonReport {
  aggregates: AggregateMetrics;
  queries: JsonQueryRecord[];
  environment: JsonReportEnvironment;
}

/** Builds the --json report from the run's outcomes: aggregates via the one
 * shared aggregateMetrics, per-query records pruned to exactly the contract
 * fields (inference/rerank diagnostics deliberately NOT carried into the
 * artifact). */
/** Per-layer row counts for the report's `layersSeeded` (R-13), read under the
 * tenant's RLS scope. Tables are a closed literal list, never interpolated input. */
async function countSeededRows(
  pool: Pool,
  tenantId: string,
): Promise<{ propositions: number; entities: number; communities: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId]);
    const count = async (table: "propositions" | "entities" | "communities"): Promise<number> =>
      Number((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n ?? 0);
    const counts = { propositions: await count("propositions"), entities: await count("entities"), communities: await count("communities") };
    await client.query("COMMIT");
    return counts;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Workstream 4 Phase 4 additions: appended as extra top-level keys ONLY when
 * supplied, so a run without them emits exactly the Workstream 2 contract. */
export interface JsonReportExtras {
  layersSeeded?: Record<string, unknown>;
  sourceTypes?: SourceTypeReport;
  paired?: PairedComparison & { onSourceTypes: SourceTypeReport };
  efArms?: Array<{ efSearch: number } & PairedComparison>;
  /** plan-rag-gaps-2026-12.md Phase 4a: appended only when the fixture has an unanswerable slice. */
  abstention?: AbstentionReport;
}

/** Floors swept for the abstention report: the cosine range the harness corpus actually spans (baselines doc (b)). */
export const ABSTENTION_FLOORS: readonly number[] = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7];

export interface AbstentionReport {
  answerableQueries: number;
  unanswerableQueries: number;
  sweep: AbstentionAtFloor[];
  /** Per unanswerable query, so a reader can see which ones a floor would not catch. */
  unanswerable: Array<{ id: string; topScore: number | null }>;
}

function abstentionExtras(outcomes: readonly QueryOutcome[]): Pick<JsonReportExtras, "abstention"> {
  const abstention = buildAbstentionReport(outcomes);
  return abstention === undefined ? {} : { abstention };
}

/** Abstention report over a run's outcomes, or undefined when the fixture has no unanswerable slice. */
export function buildAbstentionReport(outcomes: readonly QueryOutcome[]): AbstentionReport | undefined {
  const unanswerable = outcomes.filter((o) => o.category === UNANSWERABLE_CATEGORY);
  if (unanswerable.length === 0) {
    return undefined;
  }
  const answerable = answerableOutcomes(outcomes);
  return {
    answerableQueries: answerable.length,
    unanswerableQueries: unanswerable.length,
    sweep: abstentionSweep(
      answerable.map((o) => o.topScore),
      unanswerable.map((o) => o.topScore),
      ABSTENTION_FLOORS,
    ),
    unanswerable: unanswerable.map((o) => ({ id: o.id, topScore: o.topScore ?? null })),
  };
}

/** Validates the HNSW env mirrored from the server (plan-workstream-5.md A1);
 * throws on a non-integer / out-of-range ef_search or unknown scan mode. */
export function parseHnswEnv(env: Record<string, string | undefined>): {
  efSearch?: number;
  iterativeScan?: IterativeScanMode;
} {
  const raw = env.INDEXING_HNSW_EF_SEARCH;
  const efSearch = raw ? Number(raw) : undefined;
  if (efSearch !== undefined) resolveEfSearch(efSearch, 1);
  const mode = parseIterativeScan(env.INDEXING_HNSW_ITERATIVE_SCAN || "off");
  return { efSearch, iterativeScan: mode === "off" ? undefined : mode };
}

/** `result.plan.route` (plan-workstream-6.md Phase 2) read structurally so the
 * harness compiles before and after that field exists; nothing is emitted
 * while the plan has no route. */
function routeOf(plan: object): { route?: string } {
  const route = (plan as { route?: unknown }).route;
  return typeof route === "string" ? { route } : {};
}

/** Mirrors search.config.ts's rules for the two Workstream 6 switches
 * (plan-workstream-6.md D1): `SEARCH_ADAPTIVE_ROUTING` is on only for the
 * literal `"true"`; `SEARCH_MULTI_QUERY` is an integer 0-3 (unset/blank = 0).
 * Throws on anything else, so a typo'd value is a usage error, not a silently
 * mis-measured run. */
export function parseRoutingEnv(env: Record<string, string | undefined>): {
  adaptiveRouting: boolean;
  multiQuery: number;
  multiQueryContinuationMax?: number;
} {
  const adaptiveRouting = env.SEARCH_ADAPTIVE_ROUTING === "true";
  const parseCount = (name: string): number | undefined => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === "") return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0 || value > MAX_QUERY_REWRITES) {
      throw new Error(`${name} must be an integer 0-${MAX_QUERY_REWRITES}, got "${raw}"`);
    }
    return value;
  };
  const multiQuery = parseCount("SEARCH_MULTI_QUERY") ?? 0;
  const multiQueryContinuationMax = parseCount("SEARCH_MULTI_QUERY_CONTINUATION_MAX");
  // Same cross-config rule as search.config.ts's checkMultiQueryCompatibility (D4).
  if (multiQuery > 0 && env.INDEXING_HYBRID_RETRIEVAL === "true") {
    throw new Error("SEARCH_MULTI_QUERY > 0 is unsupported with INDEXING_HYBRID_RETRIEVAL=true");
  }
  return { adaptiveRouting, multiQuery, ...(multiQueryContinuationMax !== undefined ? { multiQueryContinuationMax } : {}) };
}

/** The --json `environment` keys for the routing knobs: nothing at all when both
 * are unset, so a pre-Workstream-6 run's artifact is byte-identical. */
export function routingEnvironmentFields(routingEnv: ReturnType<typeof parseRoutingEnv>): Partial<JsonReportEnvironment> {
  return {
    ...(routingEnv.adaptiveRouting ? { adaptiveRouting: true } : {}),
    ...(routingEnv.multiQuery > 0 ? { multiQuery: routingEnv.multiQuery } : {}),
    ...(routingEnv.multiQueryContinuationMax !== undefined
      ? { multiQueryContinuationMax: routingEnv.multiQueryContinuationMax }
      : {}),
  };
}

/** GOLDEN_SET_EF_ARMS="40,100" -> [40, 100]; throws on an invalid entry. */
export function parseEfArms(raw: string | undefined): number[] {
  return (raw ?? "")
    .split(",")
    .filter((x) => x !== "")
    .map((x) => {
      const ef = Number(x);
      resolveEfSearch(ef, 1);
      return ef;
    });
}

export function buildJsonReport(
  outcomes: readonly QueryOutcome[],
  environment: JsonReportEnvironment,
  extras: JsonReportExtras = {},
): JsonReport & JsonReportExtras {
  return {
    aggregates: aggregateMetrics(outcomes),
    queries: answerableOutcomes(outcomes).map((o) => ({
      id: o.id,
      precisionAt10: o.precisionAt10,
      reciprocalRank: o.reciprocalRank,
      recallAt10: o.recallAt10,
      ndcgAt10: o.ndcgAt10,
      latencyMs: o.latencyMs,
      rankedLabels: o.rankedLabels,
      relevant: o.relevant,
      ...(o.route !== undefined ? { route: o.route } : {}),
      ...(o.rowArms !== undefined ? { rowArms: o.rowArms } : {}),
    })),
    environment,
    ...extras,
  };
}

const GATE_AGGREGATE_KEYS = ["precisionAt10", "mrr", "recallAt10", "ndcgAt10"] as const;
export type GateAggregateKey = (typeof GATE_AGGREGATE_KEYS)[number];

export interface GateBaselineEntry {
  value: number;
  tolerance: number;
}

export type GateBaseline = Partial<Record<GateAggregateKey, GateBaselineEntry>>;

export interface GateBreach {
  metric: GateAggregateKey;
  baselineValue: number;
  tolerance: number;
  actual: number;
}

/** Validates the --gate baseline file's shape: a JSON object keyed by KNOWN
 * aggregate metric names, each `{ value, tolerance }` with finite numbers
 * and a non-negative tolerance. A baseline naming no aggregate at all is
 * rejected rather than vacuously passing every future run; an unknown metric
 * name is rejected rather than silently never compared (a typo'd key would
 * otherwise disable exactly the gate someone thought they had configured). */
export function parseGateBaseline(raw: unknown): GateBaseline {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("golden-set baseline must be a JSON object keyed by aggregate metric name");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error("golden-set baseline names no aggregates — nothing would ever be gated");
  }
  const baseline: GateBaseline = {};
  for (const [key, entry] of entries) {
    if (!GATE_AGGREGATE_KEYS.includes(key as GateAggregateKey)) {
      throw new Error(
        `golden-set baseline key "${key}" is not a known aggregate (known: ${GATE_AGGREGATE_KEYS.join(", ")})`,
      );
    }
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`golden-set baseline entry "${key}" must be an object { value, tolerance }`);
    }
    const { value, tolerance } = entry as Record<string, unknown>;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`golden-set baseline entry "${key}".value must be a finite number`);
    }
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
      throw new Error(`golden-set baseline entry "${key}".tolerance must be a finite non-negative number`);
    }
    baseline[key as GateAggregateKey] = { value, tolerance };
  }
  return baseline;
}

/** A breach is an aggregate STRICTLY below its baseline value minus tolerance
 * — exactly at the tolerance edge still passes ("regresses beyond
 * tolerance"). Only baselined metrics are compared; a metric absent from the
 * baseline is unchecked, not failing. */
export function evaluateGate(aggregates: AggregateMetrics, baseline: GateBaseline): GateBreach[] {
  const breaches: GateBreach[] = [];
  for (const metric of GATE_AGGREGATE_KEYS) {
    const entry = baseline[metric];
    if (entry === undefined) {
      continue;
    }
    const actual = aggregates[metric];
    if (actual < entry.value - entry.tolerance) {
      breaches.push({ metric, baselineValue: entry.value, tolerance: entry.tolerance, actual });
    }
  }
  return breaches;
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
        // Workstream 2 Phase 2 (plan-workstream-2.md Assumptions): the
        // judgment marker is appended HERE, at seed time, iff the content
        // doesn't already carry one — marker-free corpus files get their
        // own marker, and the legacy fixture's inline markers pass through
        // unchanged (no doubling).
        content: withDocMarker(doc.content, doc.sourceID),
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

/** Resolves a hit's DOCUMENT label: the `[[DOC:<sourceID>]]` marker of the
 * document the hit came from, wherever in that document the hit's own chunk
 * sits. The marker is appended once, at the END of each seeded document, so
 * it lands in the document's last chunk only (chunker windows split the
 * rest) — judging a hit by its own content's marker therefore scored a
 * correct hit on any earlier chunk as irrelevant (Workstream 3 Phase 2
 * finding; it understated recall for every multi-chunk document). Resolved
 * through the same public GetRef use case a real caller has — chunk or
 * proposition ref → its documentRef → the document's content — so the seeded
 * content (and therefore every embedding) is untouched. `labelCache` memoizes
 * per document id. A hit that cannot be resolved falls back to its own
 * inline marker, which is the pre-fix behaviour for that hit, never a guess. */
async function resolveDocLabel(
  hit: { ref: { type: string; id: string }; content: string },
  getRef: RefReader,
  labelContext: QueryContext,
  labelCache: Map<string, string | undefined>,
): Promise<string | undefined> {
  const inline = hit.content.match(MARKER_PATTERN)?.[1];
  const documentId = await resolveDocumentId(hit.ref, getRef, labelContext);
  if (documentId === undefined) {
    return inline;
  }
  return (await cachedDocLabel(documentId, getRef, labelContext, labelCache)) ?? inline;
}

/** The id of the document a chunk/proposition ref belongs to; `undefined` for
 * any other ref type or when the detail carries no documentRef. */
async function resolveDocumentId(
  ref: { type: string; id: string },
  getRef: RefReader,
  labelContext: QueryContext,
): Promise<string | undefined> {
  const prefix = ref.type === "chunk" ? "chunk" : ref.type === "proposition" ? "prop" : undefined;
  if (prefix === undefined) {
    return undefined;
  }
  const detail = await getRef.execute(`${prefix}:${ref.id}`, labelContext);
  return "documentRef" in detail ? detail.documentRef.id : undefined;
}

/** A document's `[[DOC:<sourceID>]]` marker, fetched once per document id. */
async function cachedDocLabel(
  documentId: string,
  getRef: RefReader,
  labelContext: QueryContext,
  labelCache: Map<string, string | undefined>,
): Promise<string | undefined> {
  if (!labelCache.has(documentId)) {
    const doc = await getRef.execute(`doc:${documentId}`, labelContext);
    labelCache.set(documentId, "content" in doc ? doc.content.match(MARKER_PATTERN)?.[1] : undefined);
  }
  return labelCache.get(documentId);
}

type RefReader = Pick<GetRef, "execute">;

const AGGREGATE_SOURCE_TYPES: ReadonlySet<string> = new Set(["summary", "community"]);

/** Aggregate-hit judgment (plan-workstream-4.md A5): a summary is credited to
 * the document of its best member: the first member whose document is
 * labeled relevant, else the first member that resolves to any labeled
 * document, else `undefined` (zero resolvable members, or a `NOT_FOUND`
 * summary/member mid-judgment, which just skips that member). Never uses the
 * summary text's own `[[DOC:]]` marker. */
export async function judgeAggregateLabel(
  summaryId: string,
  getRef: RefReader,
  labelContext: QueryContext,
  labelCache: Map<string, string | undefined>,
  relevant: ReadonlySet<string>,
): Promise<string | undefined> {
  const detail = await getRef.execute(`summary:${summaryId}`, labelContext);
  if (!("memberRefs" in detail)) {
    return undefined;
  }
  let firstLabel: string | undefined;
  for (const member of detail.memberRefs) {
    const documentId = await resolveDocumentId({ type: "chunk", id: member.id }, getRef, labelContext);
    if (documentId === undefined) {
      continue;
    }
    const label = await cachedDocLabel(documentId, getRef, labelContext, labelCache);
    if (label === undefined) {
      continue;
    }
    if (relevant.has(label)) {
      return label;
    }
    firstLabel ??= label;
  }
  return firstLabel;
}

/** Judges ranked results in rank order: chunk/proposition hits by their
 * document marker (resolveDocLabel), summary hits via judgeAggregateLabel. */
export async function judgeHits(
  results: ReadonlyArray<{ ref: { type: string; id: string }; content: string }>,
  getRef: RefReader,
  labelContext: QueryContext,
  labelCache: Map<string, string | undefined>,
  relevant: ReadonlySet<string>,
): Promise<JudgedHit[]> {
  const hits: JudgedHit[] = [];
  for (const r of results) {
    const label =
      r.ref.type === "summary"
        ? await judgeAggregateLabel(r.ref.id, getRef, labelContext, labelCache, relevant)
        : await resolveDocLabel(r, getRef, labelContext, labelCache);
    hits.push({ sourceType: r.ref.type, ...(label !== undefined ? { label } : {}) });
  }
  return hits;
}

/** Document labels in rank order, each document once (its best-ranked hit),
 * so an aggregate and its own member chunk count the document once. */
export function labelsFromHits(hits: readonly JudgedHit[]): string[] {
  const labels: string[] = [];
  for (const h of hits) {
    if (h.label !== undefined && !labels.includes(h.label)) {
      labels.push(h.label);
    }
  }
  return labels;
}

export interface SourceTypeMetric {
  sourceType: string;
  hits: number;
  /** Hits whose label is relevant AND is that document's best-ranked hit in
   * its query (a document is credited once). */
  relevantHits: number;
  precision: number;
}

export interface SourceTypeReport {
  perSourceType: SourceTypeMetric[];
  aggregateHits: number;
  /** aggregate hits / all hits across the outcomes (R3 "share of top-10"). */
  aggregateShare: number;
  /** Fraction of labeled aggregate hits whose document also has a direct
   * chunk/proposition hit in the same result list (T16/R3). */
  overlapRate: number;
}

export function sourceTypeReport(outcomes: ReadonlyArray<Pick<QueryOutcome, "hits" | "relevant">>): SourceTypeReport {
  const byType = new Map<string, { hits: number; relevantHits: number }>();
  let totalHits = 0;
  let aggregateHits = 0;
  let labeledAggregates = 0;
  let overlapping = 0;
  for (const o of outcomes) {
    const hits = o.hits ?? [];
    const relevant = new Set(o.relevant);
    const direct = new Set(hits.filter((h) => !AGGREGATE_SOURCE_TYPES.has(h.sourceType)).map((h) => h.label));
    const credited = new Set<string>();
    for (const h of hits) {
      totalHits++;
      const bucket = byType.get(h.sourceType) ?? { hits: 0, relevantHits: 0 };
      bucket.hits++;
      byType.set(h.sourceType, bucket);
      const firstForDoc = h.label !== undefined && !credited.has(h.label);
      if (h.label !== undefined) {
        credited.add(h.label);
      }
      if (firstForDoc && relevant.has(h.label!)) {
        bucket.relevantHits++;
      }
      if (AGGREGATE_SOURCE_TYPES.has(h.sourceType)) {
        aggregateHits++;
        if (h.label !== undefined) {
          labeledAggregates++;
          if (direct.has(h.label)) {
            overlapping++;
          }
        }
      }
    }
  }
  return {
    perSourceType: [...byType.entries()].map(([sourceType, b]) => ({
      sourceType,
      hits: b.hits,
      relevantHits: b.relevantHits,
      precision: b.hits === 0 ? 0 : b.relevantHits / b.hits,
    })),
    aggregateHits,
    aggregateShare: totalHits === 0 ? 0 : aggregateHits / totalHits,
    overlapRate: labeledAggregates === 0 ? 0 : overlapping / labeledAggregates,
  };
}

export interface TemporalTop1Flip {
  id: string;
  from: string;
  to: string | undefined;
}

/** R1/T14: temporal-stratum queries whose top-1 was a relevant (current)
 * document with aggregates off and is not with them on. Queries are paired
 * by id; a query missing from either arm is ignored. */
export function temporalTop1Flips(
  off: readonly QueryOutcome[],
  on: readonly QueryOutcome[],
  category = "temporal",
): TemporalTop1Flip[] {
  const onById = new Map(on.map((o) => [o.id, o]));
  const flips: TemporalTop1Flip[] = [];
  for (const before of off) {
    const after = onById.get(before.id);
    const from = before.rankedLabels[0];
    if (after === undefined || before.category !== category || from === undefined) {
      continue;
    }
    if (!before.relevant.includes(from)) {
      continue;
    }
    const to = after.rankedLabels[0];
    if (to === undefined || !after.relevant.includes(to)) {
      flips.push({ id: before.id, from, to });
    }
  }
  return flips;
}

export interface PairedComparison {
  off: AggregateMetrics;
  on: AggregateMetrics;
  delta: AggregateMetrics;
  categories: Array<{ category: string; offNdcgAt10: number; onNdcgAt10: number; deltaNdcgAt10: number }>;
  p95LatencyMs: { off: number; on: number };
  temporalTop1Flips: TemporalTop1Flip[];
}

export function comparePaired(off: readonly QueryOutcome[], on: readonly QueryOutcome[]): PairedComparison {
  const a = aggregateMetrics(off);
  const b = aggregateMetrics(on);
  const onCategories = new Map(aggregateByCategory(on).map((c) => [c.category, c]));
  return {
    off: a,
    on: b,
    delta: {
      precisionAt10: b.precisionAt10 - a.precisionAt10,
      mrr: b.mrr - a.mrr,
      recallAt10: b.recallAt10 - a.recallAt10,
      ndcgAt10: b.ndcgAt10 - a.ndcgAt10,
    },
    categories: aggregateByCategory(off).flatMap((c) => {
      const other = onCategories.get(c.category);
      return other === undefined
        ? []
        : [{ category: c.category, offNdcgAt10: c.ndcgAt10, onNdcgAt10: other.ndcgAt10, deltaNdcgAt10: other.ndcgAt10 - c.ndcgAt10 }];
    }),
    p95LatencyMs: {
      off: percentile(off.map((o) => o.latencyMs), 95),
      on: percentile(on.map((o) => o.latencyMs), 95),
    },
    temporalTop1Flips: temporalTop1Flips(off, on),
  };
}

/** Rule 10 guard + seeding in one callable: `guard` runs synchronously
 * BEFORE anything else (BuildRaptorTree.execute begins with a destructive
 * clearSummaries), then the corpus is seeded, then Layer 3 if requested.
 * Weak guard by design: it only refuses the real dogfood DB name. */
export async function seedGuarded<S, R>(steps: {
  guard: () => void;
  seedCorpus: () => Promise<S>;
  buildLayer3?: () => Promise<R>;
}): Promise<{ seeded: S; layer3?: R }> {
  steps.guard();
  const seeded = await steps.seedCorpus();
  if (steps.buildLayer3 === undefined) {
    return { seeded };
  }
  return { seeded, layer3: await steps.buildLayer3() };
}

/** Constructs the eval's Search with the source-type set the arm asks for
 * (buildSearchSourceTypes, the one definition the composition roots share). */
export function buildEvalSearch(deps: Omit<SearchDeps, "sourceTypes">, includeSummaries: boolean): Search {
  return new Search({ ...deps, sourceTypes: buildSearchSourceTypes({ includeSummaries }) });
}

/** Receives the evidence observer's last assessment (set by `SearchDeps.onEvidence`, cleared before each query). */
export interface EvidenceProbe {
  last: EvidenceAssessment | undefined;
}

/** Step 6 of main()'s own numbered comment — runs every fixture query
 * through the real Search pipeline, judging relevance by the corpus's own
 * [[DOC:<sourceID>]] marker, resolved at DOCUMENT granularity (see
 * resolveDocLabel) and de-duplicated to a document's best-ranked hit — so
 * precision@10 counts distinct relevant documents, not repeated chunks. */
async function runQueries(
  fixture: Fixture,
  searchUseCase: Search,
  baseQueryContext: QueryContext,
  getRef: GetRef,
  probe: EvidenceProbe,
): Promise<QueryOutcome[]> {
  const outcomes: QueryOutcome[] = [];
  // Label resolution is bookkeeping, not retrieval: it must see every row the
  // search could have returned, whatever temporal/supersession widening the
  // query itself inferred (GetRef never infers), at the widest access level.
  const labelContext: QueryContext = {
    ...baseQueryContext,
    accessLevel: "confidential",
    includeSuperseded: true,
    includeExpired: true,
  };
  const labelCache = new Map<string, string | undefined>();
  for (const q of fixture.queries) {
    const queryContext: QueryContext = {
      ...baseQueryContext,
      ...(q.asOf !== undefined ? { asOf: q.asOf } : {}),
      ...(q.includeExpired !== undefined ? { includeExpired: q.includeExpired } : {}),
      ...(q.components !== undefined ? { components: q.components } : {}),
    };
    // Workstream 2 Phase 2: wall-clock around execute — the per-query
    // latency signal (p50/p95 printed, latencyMs in the --json artifact),
    // explicitly non-gating (plan-workstream-2.md Phase 2).
    const startedAt = Date.now();
    probe.last = undefined;
    const result = await searchUseCase.execute(q.query, queryContext, { limit: SEARCH_LIMIT });
    const latencyMs = Date.now() - startedAt;
    const relevant = new Set(q.relevant);
    const hits = await judgeHits(result.results, getRef, labelContext, labelCache, relevant);
    const rankedLabels = labelsFromHits(hits);
    outcomes.push({
      id: q.id,
      query: q.query,
      category: q.category,
      precisionAt10: precisionAtK(rankedLabels, relevant, SEARCH_LIMIT),
      reciprocalRank: reciprocalRank(rankedLabels, relevant),
      recallAt10: recallAtK(rankedLabels, relevant, SEARCH_LIMIT),
      ndcgAt10: ndcgAtK(rankedLabels, relevant, SEARCH_LIMIT),
      latencyMs,
      rankedLabels,
      relevant: q.relevant,
      ...routeOf(result.plan),
      ...(result.plan.rowArms !== undefined ? { rowArms: result.plan.rowArms } : {}),
      inferenceOutcome: result.plan.inference.outcome,
      inferenceWidened: result.plan.inference.widened,
      rerankApplied: result.plan.rerank.applied,
      rerankFallback: result.plan.rerank.fallback,
      ...(probe.last?.topScore !== undefined ? { topScore: probe.last.topScore } : {}),
      hits,
    });
  }
  return outcomes;
}

/** Step 7 of main()'s own numbered comment — prints the per-query table plus
 * the aggregate precision@10/MRR/recall@10/NDCG@10/rerank/latency summary
 * lines and the per-category aggregate rows (Workstream 2 Phase 2). The
 * header/underline are built with the same padEnd widths as the data rows so
 * the columns cannot drift apart; the pre-Phase-2 columns keep their exact
 * original widths (default run byte-comparable apart from the new columns). */
function printReport(allOutcomes: QueryOutcome[]): void {
  // INV-E1: the ranking means below are over the answerable queries only; the unanswerable slice has its own section.
  const outcomes = answerableOutcomes(allOutcomes);
  console.info("");
  console.info(
    [
      "query".padEnd(30),
      "P@10".padEnd(7),
      "RR".padEnd(7),
      "R@10".padEnd(7),
      "NDCG@10".padEnd(7),
      "inference".padEnd(18),
      "rerank".padEnd(19),
      "ranked (top 10, by [[DOC:...]] label)",
    ].join(" "),
  );
  console.info(
    [
      "-----".padEnd(30),
      "----".padEnd(7),
      "--".padEnd(7),
      "----".padEnd(7),
      "-------".padEnd(7),
      "---------".padEnd(18),
      "------".padEnd(19),
      "--------------------------------------",
    ].join(" "),
  );
  for (const o of allOutcomes) {
    const inference = `${o.inferenceOutcome}/${o.inferenceWidened ? "widened" : "not-widened"}`;
    const rerank = formatRerankStatus(o);
    console.info(
      `${o.id.padEnd(30)} ${o.precisionAt10.toFixed(2).padEnd(7)} ${o.reciprocalRank.toFixed(2).padEnd(7)} ${o.recallAt10.toFixed(2).padEnd(7)} ${o.ndcgAt10.toFixed(2).padEnd(7)} ${inference.padEnd(18)} ${rerank.padEnd(19)} ${o.rankedLabels.join(", ")}`,
    );
  }
  const aggregates = aggregateMetrics(outcomes);
  console.info("");
  console.info(`precision@10 (mean over ${outcomes.length} queries): ${aggregates.precisionAt10.toFixed(4)}`);
  console.info(`MRR          (mean over ${outcomes.length} queries): ${aggregates.mrr.toFixed(4)}`);
  console.info(`recall@10    (mean over ${outcomes.length} queries): ${aggregates.recallAt10.toFixed(4)}`);
  console.info(`NDCG@10      (mean over ${outcomes.length} queries): ${aggregates.ndcgAt10.toFixed(4)}`);
  const latencies = allOutcomes.map((o) => o.latencyMs);
  console.info(`latency      (over ${allOutcomes.length} queries): p50=${percentile(latencies, 50)}ms p95=${percentile(latencies, 95)}ms`);
  const rerankApplied = outcomes.filter((o) => o.rerankApplied).length;
  const rerankFallback = outcomes.filter((o) => o.rerankFallback).length;
  console.info(
    `rerank       (over ${outcomes.length} queries): applied=${rerankApplied} fallback=${rerankFallback} disabled=${
      outcomes.length - rerankApplied - rerankFallback
    }`,
  );
  if (outcomes.some((o) => o.hits !== undefined)) {
    const report = sourceTypeReport(outcomes);
    for (const m of report.perSourceType) {
      console.info(
        `source ${m.sourceType.padEnd(11)} hits=${m.hits} relevant=${m.relevantHits} precision=${m.precision.toFixed(4)}`,
      );
    }
    console.info(
      `aggregates   share of top-10=${report.aggregateShare.toFixed(4)} overlap-with-direct-hits=${report.overlapRate.toFixed(4)}`,
    );
  }
  const abstention = buildAbstentionReport(allOutcomes);
  if (abstention !== undefined) {
    console.info(
      `abstention   (${abstention.answerableQueries} answerable, ${abstention.unanswerableQueries} unanswerable; top pre-policy score, floor sweep):`,
    );
    for (const row of abstention.sweep) {
      console.info(`  floor ${row.floor.toFixed(2)}: answerable-recall=${row.answerableRecall.toFixed(4)} abstain-rate=${row.abstainRate.toFixed(4)}`);
    }
  }
  for (const row of aggregateByCategory(outcomes)) {
    console.info(
      `category ${row.category} (over ${row.queries} queries): precision@10=${row.precisionAt10.toFixed(4)} MRR=${row.mrr.toFixed(4)} recall@10=${row.recallAt10.toFixed(4)} NDCG@10=${row.ndcgAt10.toFixed(4)}`,
    );
  }
}

// --- Main ------------------------------------------------------------------

async function main(): Promise<number> {
  // Workstream 2 Phase 2: the --json artifact's environment.durationMs
  // measures the WHOLE run from here (Date.now()).
  const runStartedAt = Date.now();

  let args: HarnessArgs;
  try {
    args = parseHarnessArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `golden-set-search-eval: ${error instanceof Error ? error.message : String(error)}\n` +
        "usage: pnpm run eval:golden-set [--corpus <path>] [--queries <path>] [--json <path>] [--gate] [--paired]",
    );
    return 1;
  }

  if (!POSTGRES_DB || !POSTGRES_USER) {
    console.error(
      "golden-set-search-eval: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER " +
        "(POSTGRES_HOST defaults to 'localhost', POSTGRES_PORT defaults to 5432, " +
        "POSTGRES_PASSWORD may be empty depending on server auth config). " +
        "Run `docker compose up -d --wait postgres` and `pnpm run migrate:apply` first.",
    );
    return 1;
  }

  // Rule 10: refuse the production DB before ANY write (tenant provisioning
  // included), not only before Layer 3's destructive clearSummaries.
  assertSafeTestPostgres();

  // Workstream 2 Phase 2: the legacy single-file fixture is always the base;
  // --corpus/--queries each replace their own half (see composeFixture). A
  // zero-query fixture is rejected up front rather than reporting NaN
  // aggregate means (0/0) into a report a gate might later compare.
  const legacyFixture: Fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf-8"));
  const corpusFile: CorpusFile | undefined =
    args.corpusPath !== undefined ? JSON.parse(readFileSync(args.corpusPath, "utf-8")) : undefined;
  const queriesFile: QueriesFile | undefined =
    args.queriesPath !== undefined ? JSON.parse(readFileSync(args.queriesPath, "utf-8")) : undefined;
  const fixture = composeFixture(legacyFixture, corpusFile, queriesFile);
  if (fixture.queries.length === 0) {
    console.error(
      "golden-set-search-eval: fixture has no queries — the aggregate means would be 0/0; refusing to run " +
        "(fix the fixture or pass a non-empty --queries file)",
    );
    return 1;
  }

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
    // STALE-WIRING FIX (not a Phase 2 deliverable — pre-existing breakage in
    // this file, fixed here because it is the file this phase delivers):
    // DocumentIngestServiceDeps.enrichmentLayerConfigResolver became REQUIRED
    // in commit 3641acb ("Gate expensive code-indexing enrichment layers
    // behind admin config"), which updated apps/server/src/main.ts's
    // construction (same `new PgEnrichmentLayerConfigStore(pools,
    // tenantResolver)` pair as every other indexing Postgres adapter here)
    // but left this harness's stale — invisible to `tsc -b`, which does not
    // cover tools/. Unfixed, every seeded document hits
    // index-document.ts:118's `undefined.resolve` TypeError inside its
    // try/catch and silently degrades to defaultEnrichmentLayerConfig,
    // logging an error per document — exactly the silently-wrong-signal
    // posture this workstream exists to kill, in the run the CI gate
    // consumes.
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore(pools, tenantResolver);
    const { enricher, liveLlm } = buildEnricher();
    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker,
      enricher,
      embedder,
      tenantResolver,
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver,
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
    // The seeding call is wrapped in summarizeEnrichmentDegrades ONLY when the
    // no-live-LLM stand-in is wired (header "STDERR BUDGET"): the stand-in's
    // per-chunk enrichment failures are the designed baseline, and their
    // per-event pipeline echo (1149 events / ~573KB on the 2026-10-11
    // full-corpus run) overflowed the eval runner's stderr capture cap after
    // the run had already completed. A live-LLM run passes enabled=false —
    // its enrichment failures are real signals and stay per-event.
    // Workstream 4 Phase 4: Layer 3 is seeded when the run needs aggregates
    // (--paired, or SEARCH_INCLUDE_SUMMARIES=true). Rule 10 guard first.
    const includeSummariesEnv = process.env.SEARCH_INCLUDE_SUMMARIES === "true";
    const seedLayer3 = args.paired === true || includeSummariesEnv;
    const buildRaptorTree = new BuildRaptorTree({
      raptorStore: new PgRaptorStore(pools, tenantResolver),
      clusterEngine: new UmapGmmClusterEngine(),
      enricher,
      embedder,
    });
    const { result: guardedSeed, degrades } = await summarizeEnrichmentDegrades(!liveLlm, () =>
      seedGuarded({
        guard: assertSafeTestPostgres,
        seedCorpus: () => seedCorpus(fixture, documentIngest, tenantId, now),
        ...(seedLayer3 ? { buildLayer3: () => buildRaptorTree.execute(tenantId) } : {}),
      }),
    );
    const seeded = guardedSeed.seeded;
    const layer3 = guardedSeed.layer3;
    if (seedLayer3) {
      console.info(
        `golden-set-search-eval: Layer 3 seeded — summaries=${layer3?.summariesCreated ?? 0} levels=[${(layer3?.levelsBuilt ?? []).join(",")}]` +
          (liveLlm ? "" : " (no live LLM: summarizeCluster fails by design, expect zero summaries; this run cannot judge aggregates)"),
      );
    }
    const { chunksIndexed, docsIndexed, skippedDocs } = seeded;
    console.info(
      `golden-set-search-eval: seeded ${docsIndexed}/${fixture.corpus.length} documents (${chunksIndexed} chunks) through DocumentIngest` +
        (skippedDocs.length > 0 ? ` — SKIPPED: ${skippedDocs.join(", ")}` : ""),
    );
    const degradeTotal = [...degrades.values()].reduce((sum, count) => sum + count, 0);
    if (degradeTotal > 0) {
      console.info(
        `golden-set-search-eval: ${degradeTotal} expected enrichment degrade events counted during seeding ` +
          `(no live LLM stand-in — per layer: ${ENRICHMENT_LAYERS.map((layer) => `${layer}=${degrades.get(layer) ?? 0}`).join(", ")}) ` +
          "— chunks degrade to raw-content embedding per the pipeline's own failure path; each event's per-chunk " +
          "console.error (packages/indexing/src/app/ingest-pipeline.ts logEnrichmentFailure) is summarized into this " +
          "line so the run's stderr fits the eval runner's capture cap (2026-10-11 full-corpus run: 1149 events / " +
          "~573KB overflowed it after the run had already completed)",
      );
    }

    // 5. search/'s real Search pipeline. WP6: SEARCH_INFER_CONTEXT (env),
    // mirroring the real app's own flag name (apps/server/src/config/
    // search.config.ts, Assumption A6) — off by default (this script's own
    // "before" run), on when the caller sets it (the "after" run WP6 asks
    // for). This is search/-side consumption only (architecture rule 13);
    // no enrichment/-side change.
    const inferQueryContext = process.env.SEARCH_INFER_CONTEXT === "true";
    // docs/plans/plan-workstream-3.md Phase 5: reads the SAME env var the
    // server's indexing.config.ts does (literal "true" only — default OFF),
    // mirrored here rather than imported (apps/server isn't an importable
    // package; same convention as `enabledUnlessLiterallyFalse` above), so
    // this harness measures the configuration the operator actually runs.
    // `recurringWindowsEnabled` stays at the constructor default, exactly as
    // before this change.
    const hybridRetrieval = process.env.INDEXING_HYBRID_RETRIEVAL === "true";
    // plan-workstream-5.md A1: same mirrored-env convention for the HNSW
    // knobs, validated up front (an invalid value is a usage error, not a
    // mid-run query failure). No capability probe: the eval DB is the target.
    let efSearch: number | undefined;
    let iterativeScan: IterativeScanMode | undefined;
    try {
      ({ efSearch, iterativeScan } = parseHnswEnv(process.env));
    } catch (error) {
      console.error(`golden-set-search-eval: invalid HNSW env — ${(error as Error).message}`);
      return 1;
    }
    // plan-workstream-6.md Phase 1a: same mirrored-env, fail-up-front
    // convention. Parsed and recorded only; `Search` consumes them from
    // Phase 3/6 onward.
    let routingEnv: ReturnType<typeof parseRoutingEnv>;
    try {
      routingEnv = parseRoutingEnv(process.env);
    } catch (error) {
      console.error(`golden-set-search-eval: invalid routing env — ${(error as Error).message}`);
      return 1;
    }
    const indexQuery: IndexQuery = new PgIndexQuery(pools, tenantResolver, graphStore, undefined, {
      hybridRetrieval,
      efSearch,
      iterativeScan,
    });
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
    const evidenceProbe: EvidenceProbe = { last: undefined };
    const searchDeps: Omit<SearchDeps, "sourceTypes"> = {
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
      // Phase 4a: observe-only evidence, so the run records each query's top PRE-policy score for the abstention sweep. It
      // changes no result (INV-E6); the floor is swept offline, so none is configured here.
      evidenceMode: "observe",
      hybridRetrieval,
      onEvidence: (assessment) => {
        evidenceProbe.last = assessment;
      },
    };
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
    // Workstream 4 Phase 4 (spec A4): --paired runs the SAME seeded tenant
    // twice, aggregates off then on; otherwise one arm, env-driven. The
    // first arm is the primary report (the baseline-comparable one for
    // --gate).
    const getRef = new GetRef({ indexQuery });
    const arms: boolean[] = args.paired === true ? [false, true] : [includeSummariesEnv];
    const armOutcomes: QueryOutcome[][] = [];
    for (const includeSummaries of arms) {
      console.info(`golden-set-search-eval: arm includeSummaries=${includeSummaries}`);
      const arm = await runQueries(fixture, buildEvalSearch(searchDeps, includeSummaries), baseQueryContext, getRef, evidenceProbe);
      printReport(arm);
      armOutcomes.push(arm);
    }
    // plan-workstream-5.md Phase 4: GOLDEN_SET_EF_ARMS=40,100,... re-runs the
    // SAME seeded tenant with each hnsw.ef_search (knobs-on statement) and
    // pairs it against the primary arm — no reseeding between arms.
    const efArms: Array<{ efSearch: number } & PairedComparison> = [];
    for (const ef of parseEfArms(process.env.GOLDEN_SET_EF_ARMS)) {
      console.info(`golden-set-search-eval: arm efSearch=${ef}`);
      const efQuery = new PgIndexQuery(pools, tenantResolver, graphStore, undefined, {
        hybridRetrieval,
        efSearch: ef,
        // Same iterative-scan env as the primary arm so only ef differs.
        iterativeScan,
      });
      const efOutcomes = await runQueries(
        fixture,
        buildEvalSearch({ ...searchDeps, indexQuery: efQuery }, arms[0]!),
        baseQueryContext,
        getRef,
        evidenceProbe,
      );
      const cmp = comparePaired(armOutcomes[0]!, efOutcomes);
      efArms.push({ efSearch: ef, ...cmp });
      console.info(
        `ef-arm       ef=${ef} NDCG@10=${cmp.on.ndcgAt10.toFixed(4)} (d ${cmp.delta.ndcgAt10.toFixed(4)}) ` +
          `MRR=${cmp.on.mrr.toFixed(4)} (d ${cmp.delta.mrr.toFixed(4)}) R@10=${cmp.on.recallAt10.toFixed(4)} ` +
          `(d ${cmp.delta.recallAt10.toFixed(4)}) p95 off=${cmp.p95LatencyMs.off}ms on=${cmp.p95LatencyMs.on}ms`,
      );
    }
    const outcomes = armOutcomes[0]!;
    const pairedOutcomes = armOutcomes[1];
    const paired =
      pairedOutcomes === undefined
        ? undefined
        : { ...comparePaired(outcomes, pairedOutcomes), onSourceTypes: sourceTypeReport(answerableOutcomes(pairedOutcomes)) };
    if (paired !== undefined) {
      console.info(
        `paired       delta NDCG@10=${paired.delta.ndcgAt10.toFixed(4)} MRR=${paired.delta.mrr.toFixed(4)} ` +
          `p95 latency off=${paired.p95LatencyMs.off}ms on=${paired.p95LatencyMs.on}ms ` +
          `temporal top-1 flips=${paired.temporalTop1Flips.length}`,
      );
    }

    // 8. Workstream 2 Phase 2: the --json artifact and the optional --gate.
    // Both consume the ONE shared aggregateMetrics, so the printed numbers,
    // the artifact, and the gate comparison can never disagree. The JSON is
    // written before the gate evaluates so a breach run still leaves its
    // evidence behind; a crashed run writes nothing (see header).
    const environment: JsonReportEnvironment = {
      // Fixture identity is ALWAYS recorded: the flag value when passed, the
      // legacy fixture's display path otherwise (the legacy fixture supplies
      // whichever half a flag did not — see composeFixture). The contract's
      // "fixture name" field; a no-flag run's artifact previously had none.
      corpusPath: args.corpusPath ?? LEGACY_FIXTURE_DISPLAY_PATH,
      queriesPath: args.queriesPath ?? LEGACY_FIXTURE_DISPLAY_PATH,
      rankingOverrides: rankingOverridesApplied,
      rerankEnabled,
      // Same value the run's own log line prints — the pinned model id off
      // the wired Reranker port (the contract's "reranker model"; previously
      // print-only).
      rerankerModel: reranker.model,
      inferQueryContext,
      ...routingEnvironmentFields(routingEnv),
      // Plan Phase 3: "its JSON artifact records the labeling adjudication" —
      // carried from the run fixture's own recorded pass (query count
      // inspected, labels changed); absent for fixtures predating the
      // protocol (the legacy fixture).
      ...(fixture.adjudication !== undefined ? { labelingAdjudication: fixture.adjudication } : {}),
      tenantId,
      durationMs: Date.now() - runStartedAt,
    };
    const report = buildJsonReport(outcomes, environment, {
      layersSeeded: {
        documents: docsIndexed,
        chunks: chunksIndexed,
        summaries: layer3?.summariesCreated ?? 0,
        summaryLevels: layer3?.levelsBuilt ?? [],
        ...(await countSeededRows(pool, tenantId)),
        enrichmentDegrades: Object.fromEntries(degrades),
      },
      sourceTypes: sourceTypeReport(answerableOutcomes(outcomes)),
      ...abstentionExtras(outcomes),
      ...(paired !== undefined ? { paired } : {}),
      ...(efArms.length > 0 ? { efArms } : {}),
    });
    if (args.jsonPath !== undefined) {
      mkdirSync(path.dirname(args.jsonPath), { recursive: true });
      writeFileSync(args.jsonPath, `${JSON.stringify(report, null, 2)}\n`);
      console.info(`golden-set-search-eval: JSON report written to ${args.jsonPath}`);
    }

    if (args.gate) {
      const baseline = parseGateBaseline(JSON.parse(readFileSync(BASELINE_PATH, "utf-8")));
      const breaches = evaluateGate(report.aggregates, baseline);
      if (breaches.length > 0) {
        for (const breach of breaches) {
          console.error(
            `golden-set-search-eval: GATE BREACH — ${breach.metric}=${breach.actual.toFixed(4)} is below baseline ` +
              `${breach.baselineValue.toFixed(4)} − tolerance ${breach.tolerance.toFixed(4)} (${BASELINE_PATH})`,
          );
        }
        return 2;
      }
      console.info(`golden-set-search-eval: gate passed — every baselined aggregate within tolerance (${BASELINE_PATH})`);
    }

    return 0;
  } finally {
    await pool.end();
  }
}

// Entry guard: tools/bench/ and the unit test import this file's helpers, which must not run a whole eval.
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error("golden-set-search-eval: unexpected failure", error);
    process.exitCode = 1;
  }
}
