/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Search use case — the full 6-stage pipeline (spec-search.md "The Search
// pipeline"; docs/plans/plan-phase-4.md "B. The search/ Search pipeline"):
// Plan -> Embed -> Retrieve -> Rank -> Relate -> Assemble. Stages 1, 4, 6 are
// pure (no I/O); stages 2, 3, 5 are the only port calls.
import type { Embedder } from "@knowhow/embedding";
import type { InferredQueryContext, QueryRewriter } from "@knowhow/enrichment";
import type { CandidateHit, EmbeddableSourceType, IndexQuery, RelatedEntitiesForRequest } from "@knowhow/indexing";
import { RerankerCapacityExceededError, type Reranker } from "@knowhow/reranking";
import { withTimeout } from "@knowhow/timeouts";

import {
  assertQueryConsistent,
  assertRerankScaleConsistent,
  assertRerankWindowConsistent,
  CURSOR_MAX_REWRITE_CHARS,
  computeFilterHash,
  computeQueryHash,
  type CursorAfter,
  type CursorRejectionReason,
  decodeCursorForContext,
  encodeCursor,
  InvalidCursorError,
} from "../domain/cursor.js";
import { fuseCandidateArms } from "../domain/candidate-fusion.js";
import { SearchUnavailable } from "../domain/degradation.js";
import type { QueryActivityRecorder } from "../domain/query-activity.js";
import {
  type HardFilterContext,
  STRICT_SCOPE_MAX_ENTRIES,
  STRICT_SCOPE_MAX_LENGTH,
  toHardFilterContext,
  type QueryContext,
} from "../domain/query-context.js";
import { StrictScopeError } from "./errors.js";
import { mergeInferredQueryContext } from "../domain/query-context-inference.js";
import type { QueryPlan, QueryPlanner } from "../domain/query-planner.js";
import { compareScoredResults, type RankingContext, type RankingPolicy, type Ref, type ScoredResult } from "../domain/ranking-policy.js";
import { applyRerankScores } from "../domain/rerank-blend.js";
import type {
  InferenceOutcome,
  RerankApplication,
  RerankOutcome,
  RewriteYield,
  SearchOpts,
  SearchResult,
  SearchQueryOutcome,
} from "./dtos.js";
import { runArms } from "./arms.js";
import { HYDE_TIMEOUT_MS, sleep } from "./hyde-timeout.js";
import {
  computeOverfetchLimit,
  LOOKUP_OVERFETCH_FACTOR,
  LOOKUP_OVERFETCH_FLOOR,
  SEARCH_OVERFETCH_CAP,
  SEARCH_OVERFETCH_FACTOR,
  SEARCH_OVERFETCH_FLOOR,
} from "./overfetch.js";
import { assessEvidence } from "./annotate-evidence.js";
import { annotateInjection, type InjectionDetector, type InjectionFlag } from "./annotate-injection.js";
import { annotateScope, type ScopeAnnotationOutcome } from "./annotate-scope.js";
import { resolveEvidenceMode, type EvidenceAssessment, type EvidenceMode } from "../domain/evidence.js";
import { lookupSourceMarks, memorySources, refMarkKey, type UnverifiedSourcePolicy } from "./source-marking.js";
import { lookupProfilePointers, type ProfilePointerFailure, type ProfilePointerLookupPort } from "./profile-pointers.js";
import { callWithOneRetry } from "./retry.js";

/** Draft v1 default (docs/plans/plan-cross-encoder-reranking.md Phase 3). Configurable via `SearchDeps.rerankTopN`. */
export const DEFAULT_RERANK_TOP_N = 50;
/**
 * Draft v1 default. Configurable via `SearchDeps.rerankTimeoutMs`. Raised
 * from an original 300ms (code-review finding, fixed 2026-08-13): this
 * budget wraps the WHOLE `scorePairs` call, including the `setImmediate`
 * yields `XenovaReranker` inserts between tokenize/infer chunks to keep one
 * rerank from monopolizing the event loop — under concurrent load, those
 * yields queue behind other pending callbacks, adding real wall-clock time
 * that isn't inference itself. 300ms left too little headroom for that
 * scheduling overhead before a healthy rerank spuriously timed out and fell
 * back.
 */
export const DEFAULT_RERANK_TIMEOUT_MS = 500;
/** Draft v1 default — see `Search.rerank`'s docstring for why capacity-exceeded
 * gets exactly one short-delay retry, unlike every other rerank failure mode. */
export const RERANK_CAPACITY_RETRY_DELAY_MS = 50;

/** `knowhow_search`'s default `limit` (spec-mcp-server.md "Tools"). */
export const DEFAULT_SEARCH_LIMIT = 10;

/**
 * v1 `sourceTypes` (spec-search.md's frozen-v1 value:
 * `['chunk', 'proposition']`). Phase 4 originally narrowed this to `['chunk']`
 * only (propositions had no backing data yet and would degrade-to-empty
 * anyway); Layer 2 (plan-phase-5.md "Layer 2 — Propositions") widens it back
 * to the spec's frozen value now that `IndexQuery` actually returns
 * proposition candidates — a `search/`-internal config change, not a port
 * change (the pipeline itself is source-type-agnostic; `IndexQuery.
 * searchCandidates`'s `sourceTypes` union already accepted `'proposition'`
 * from freeze #4 onward). Still overridable via `SearchDeps.sourceTypes` so a
 * later phase's composition root can widen it further without touching this
 * module's logic.
 */
export const DEFAULT_SEARCH_SOURCE_TYPES: EmbeddableSourceType[] = ["chunk", "proposition"];

function countBySourceType(
  results: readonly { ref: { type: string } }[],
): NonNullable<SearchQueryOutcome["resultCountBySourceType"]> {
  const counts: NonNullable<SearchQueryOutcome["resultCountBySourceType"]> = {};
  for (const r of results) {
    const t = r.ref.type;
    if (t === "chunk" || t === "proposition" || t === "summary" || t === "community") {
      counts[t] = (counts[t] ?? 0) + 1;
    }
  }
  return counts;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

/**
 * plan-workstream-4.md A3. Pure function of an env record (no `process.env`
 * access here): composition roots and the eval harness share this one
 * parse. `SEARCH_INCLUDE_SUMMARIES === "true"` appends `summary`; any other
 * value leaves the default set.
 */
export function buildSearchSourceTypes(opts: { includeSummaries: boolean }): EmbeddableSourceType[] {
  return opts.includeSummaries ? [...DEFAULT_SEARCH_SOURCE_TYPES, "summary"] : [...DEFAULT_SEARCH_SOURCE_TYPES];
}

export function readSearchSourceTypesFromEnv(env: Record<string, string | undefined>): EmbeddableSourceType[] {
  return buildSearchSourceTypes({ includeSummaries: env.SEARCH_INCLUDE_SUMMARIES === "true" });
}

export interface SearchDeps {
  embedder: Embedder;
  queryRewriter: QueryRewriter;
  indexQuery: IndexQuery;
  /** Real instance, not faked in tests (rule-testing rule 4 — a pure domain type this module owns outright). */
  queryPlanner: QueryPlanner;
  /** Real instance, not faked in tests (rule-testing rule 4). */
  rankingPolicy: RankingPolicy;
  sourceTypes?: EmbeddableSourceType[];
  hydeTimeoutMs?: number;
  overfetchFactor?: number;
  overfetchFloor?: number;
  overfetchCap?: number;
  /**
   * plan-workstream-6.md D1/D3 — SEARCH_ADAPTIVE_ROUTING's consumption gate.
   * Default-off/undefined: `plan.route` is never consulted for behavior.
   * On: a `lookup`-route query skips HyDE (raw embed) and uses a reduced
   * overfetch pool, carried on the cursor so continuations never re-derive it.
   */
  adaptiveRouting?: boolean;
  /**
   * plan-workstream-6.md D1/D4 — SEARCH_MULTI_QUERY: number (0-3) of extra
   * paraphrase arms. Default-off/undefined/0: one retrieval, no `expand`.
   */
  multiQueryRewrites?: number;
  /**
   * plan-workstream-6.md D6 — SEARCH_MULTI_QUERY_CONTINUATION_MAX: the most
   * cursor-carried rewrites a continuation honors (default: multiQueryRewrites),
   * else the cursor is rejected `malformed` before any embed or retrieval.
   */
  multiQueryContinuationMax?: number;
  defaultLimit?: number;
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A6) — SEARCH_INFER_CONTEXT's consumption gate, threaded
  // here at construction (architecture rule 13: config resolved once, at
  // the composition root). Default-off/undefined: `search/app` requests
  // the plain (un-widened) rewrite from the port — no inference tokens
  // spent. This is a search/-side consumption decision, not
  // enrichment/-side (enrichment/'s adapter always CAN emit
  // `inferredContext`; this flag decides whether search/ ever asks it to).
  inferQueryContext?: boolean;
  // Stage 4.5 (Rerank), docs/plans/plan-cross-encoder-reranking.md Phase 3.
  // `reranker` is always wired at the composition root (same as `embedder`);
  // `rerankEnabled` is search/'s own per-request consumption decision,
  // mirroring `inferQueryContext`'s consumption-gate pattern above.
  // Bounded concurrency for `scorePairs` is the reranking/ port's own
  // concern, not search/app's (architecture rule 8/14 — the cap belongs to
  // the shared resource it protects; see `@knowhow/reranking`'s
  // `BoundedConcurrencyReranker`, wired around `reranker` at the
  // composition root). This class only ever sees ONE outcome from a
  // capacity-exceeded call: a thrown error, handled by the same generic
  // fallback catch as a timeout or a model crash below — no special-casing.
  reranker: Reranker;
  rerankEnabled?: boolean;
  rerankTopN?: number;
  rerankTimeoutMs?: number;
  /** Optional-callback convention `SynthesizeAnswer.onOutcome` already established for this module. */
  onRerankOutcome?: (outcome: RerankOutcome) => void;
  // docs/plans/plan-workstream-2.md Phase 5 — the whole-`execute` outcome
  // callback (latency + result count + top score + per-stage outcomes), the
  // same optional-callback convention `onRerankOutcome` just above
  // established. Fires exactly once per `execute`, at return time; emission
  // is try/catch-wrapped (`emitQueryOutcome` below) so a broken callback
  // degrades to a dropped observation, never a failed search — the same
  // posture `InstrumentedChatModel.safeEmit` established for OTel emission
  // (packages/llm-provider/src/chat-model/instrumented.ts). Emission is
  // INVERTED here relative to `onRerankOutcome` (which each `rerank` branch
  // fires mid-pipeline): classification (ok/zero_results/low_score), any
  // score floor, and the metric/log policy are composition-root concerns —
  // `search/` carries the raw facts only.
  onQueryOutcome?: (outcome: SearchQueryOutcome) => void;
  /**
   * Fires once per continuation page rejected with `InvalidCursorError`, with
   * its closed-enum reason, before the error propagates. Feeds
   * `search_cursor_rejected_total{reason}` so a post-deploy spike (e.g. after
   * flipping SEARCH_INCLUDE_SUMMARIES, which changes the filter hash) is
   * attributable. Best-effort: a throwing callback is swallowed.
   */
  onCursorRejected?: (reason: CursorRejectionReason, detail: { hasViewer: boolean }) => void;
  /**
   * docs/plans/plan-codebase-conventions.md Phase 5 (R23): maps a page's code hits to their container's conventions profile
   * document, for the caller's own access level. Undefined (CONVENTIONS_ENABLED off) = no lookup is ever made. Errors and
   * slowness (`conventionsPointerTimeoutMs`, default 300) degrade to no pointer; `onConventionsPointerFailure` feeds
   * `conventions_pointer_lookup_failures_total`.
   */
  conventionsPointers?: ProfilePointerLookupPort;
  conventionsPointerTimeoutMs?: number;
  onConventionsPointerFailure?: (reason: ProfilePointerFailure, error: unknown) => void;
  /** spec-activity.md — per-tenant query rate/latency/error sample sink. Best-effort; carries no query text. */
  queryActivity?: QueryActivityRecorder;
  /**
   * docs/plans/plan-agent-notes.md Phase 4 (R20d): hits whose document source is in `origins` carry `unverified: true`
   * and `origin` on the result. Injected from config (SEARCH_UNVERIFIED_SOURCES), never a literal in search/. Undefined
   * or empty = no marking and no lookup. A lookup failure fails the search (IndexQueryUnavailable), never returns an
   * unmarked note.
   */
  unverifiedSources?: UnverifiedSourcePolicy;
  /**
   * R28 usage signal: called once per returned page with each result's raw document source ("" when unknown),
   * in result order. Needs `unverifiedSources.lookup`. The callback owns bucketing (a source string is data, never a
   * metric label); best-effort, a throwing callback is dropped.
   */
  onResultSources?: (sources: string[]) => void;
  /**
   * plan-rag-gaps-2026-12.md Phase 1: SEARCH_SCOPE_FEATURES_ENABLED. Off/undefined = no `scopeMatch`/`inScopeCount`
   * (the pre-change pipeline). Resolved at the composition root (rule 13); default-on there, not here.
   */
  scopeFeaturesEnabled?: boolean;
  /** Counter hook for `search_scope_annotation_total{outcome}`. Best-effort. */
  onScopeAnnotation?: (outcome: ScopeAnnotationOutcome) => void;
  /**
   * INV-O1: an annotator failed; the search still succeeds with that annotation absent. Feeds
   * `search_annotation_degraded_total{annotation}` (closed set `scope|evidence|injection`). Best-effort.
   */
  onAnnotationDegraded?: (annotation: "scope" | "evidence" | "injection") => void;
  /** Phase 2 counters: `search_strict_scope_total{outcome}` (closed set below) and `search_strict_scope_empty_total`. Best-effort. */
  onStrictScope?: (outcome: "applied" | "rejected_flag_off" | "rejected_invalid") => void;
  onStrictScopeEmpty?: () => void;
  /** A first-page strict request that retrieved nothing (typo'd or unindexed scope tag looks exactly like this). Best-effort. */
  onStrictScopeEmptyResult?: () => void;
  /** Wall time of one injection detector pass over a page, in ms. Best-effort. */
  onInjectionScanDuration?: (surface: "search" | "fetch", durationMs: number) => void;
  /**
   * plan-rag-gaps-2026-12.md Phase 4: SEARCH_EVIDENCE_MODE (`off` | `observe` | `expose`) and SEARCH_EVIDENCE_FLOOR, a floor on
   * the pre-policy dense cosine. Off/undefined = no evidence work at all. `expose` without a floor runs as `observe`
   * (INV-E1). Resolved at the composition root (rule 13).
   */
  evidenceMode?: EvidenceMode;
  evidenceFloor?: number;
  /** INDEXING_HYBRID_RETRIEVAL: under it `baseScore` is a rank-fusion value, not a cosine, so evidence is `unknown` (INV-E3). */
  hybridRetrieval?: boolean;
  /** Observation hook for `search_evidence_total{level}` and the eval; called in `observe` and `expose`. Best-effort. */
  onEvidence?: (assessment: EvidenceAssessment) => void;
  /**
   * plan-rag-gaps-2026-12.md Phase 5: SEARCH_INJECTION_ANNOTATION_ENABLED (default off, resolved at the composition root). Off/undefined =
   * no detector call, no key. Annotate only: never an input to ranking, filtering, dedup or the cursor (INV-I1).
   */
  injectionAnnotationEnabled?: boolean;
  /** The detector; defaults to the shared `injection-shapes` leaf. A seam so a test can make it throw or count (INV-O1, I3). */
  injectionDetector?: InjectionDetector;
  /** Counting seam (INV-I3): characters scanned per detector call. Tests assert counts, never time. Best-effort. */
  onInjectionScanned?: (characters: number) => void;
  /** One call per flagged hit, with the raw document source ("" unknown; the callback buckets it) and the closed kinds. Best-effort. */
  onInjectionSuspected?: (flag: InjectionFlag) => void;
}

/**
 * True iff `item` sorts strictly AFTER `marker` in RankingPolicy's
 * deterministic total order (final_score desc, ref asc) — i.e. `item` is not
 * yet-returned continuation content for a cursor whose `after` is `marker`.
 * Delegates to `compareScoredResults` (ranking-policy.ts) instead of
 * hand-writing the same tie-break comparison a second time, so the two can
 * never drift apart (code-review finding, fixed 2026-08-13).
 */
function isAfterMarker(item: ScoredResult, marker: CursorAfter): boolean {
  return compareScoredResults(item, marker) > 0;
}

function isRelatableRef(ref: Ref): ref is { type: "chunk" | "proposition"; id: string } {
  return ref.type === "chunk" || ref.type === "proposition";
}

/** `RerankOutcome`'s single-source-of-truth projection onto the wire/plan-metadata shape (see dtos.ts). */
function rerankApplicationFor(outcome: RerankOutcome): RerankApplication {
  return outcome === "applied" ? { applied: true, fallback: false } : { applied: false, fallback: outcome === "fallback" };
  // "disabled" and "skipped" both map to { applied: false, fallback: false }
  // — neither is a real degradation, only "fallback" itself is.
}

export class Search {
  constructor(private readonly deps: SearchDeps) {}

  async execute(query: string, queryContext: QueryContext, opts: SearchOpts = {}): Promise<SearchResult> {
    const startedAt = Date.now();
    let failed = false;
    try {
      return await this.executeUnobserved(query, queryContext, opts);
    } catch (error) {
      // A client's own bad cursor is a rejected request, not a failing service: keep it out of the error count.
      failed = !(error instanceof InvalidCursorError || error instanceof StrictScopeError);
      if (error instanceof InvalidCursorError) {
        try {
          this.deps.onCursorRejected?.(error.rejection, { hasViewer: queryContext.viewer != null });
        } catch {
          // telemetry is best-effort — never mask the real rejection
        }
      }
      throw error;
    } finally {
      try {
        this.deps.queryActivity?.record({ tenantId: queryContext.tenantId, durationMs: Date.now() - startedAt, failed });
      } catch {
        // activity is best-effort — never fail a search over it
      }
    }
  }

  private async executeUnobserved(query: string, queryContext: QueryContext, opts: SearchOpts): Promise<SearchResult> {
    // `onQueryOutcome`'s durationMs clock — started before any stage runs so
    // the callback's `durationMs` covers the whole `execute` wall time
    // (planning, HyDE/embed, retrieve, rank, rerank, relate, assemble),
    // matching the plan's "measured with Date.now() inside execute". Kept
    // unconditional (not gated on the callback being present) so wiring the
    // callback can never change timing behavior — the callback only reads
    // what execute already computed.
    const startedAtMs = Date.now();
    const limit = opts.limit ?? this.deps.defaultLimit ?? DEFAULT_SEARCH_LIMIT;
    // Resolves includeExpired's tri-state to a definite boolean ( `?? false`
    // — inference never touches this field, only includePastExpired below,
    // so this is safe to compute up front regardless of cursor/page-1 path.
    // (`sourceTypes` is deployment config, never overridden below — see A12.)
    // `includePastExpired` starts false here and is overridden once its own
    // value is known (from the cursor payload, or from this request's own
    // merge) below — see query-context.ts's `toHardFilterContext` doc
    // comment for why the two fields resolve on different schedules.
    const effectiveSourceTypes = this.deps.sourceTypes ?? DEFAULT_SEARCH_SOURCE_TYPES;
    const strictScopes = this.resolveStrictScopes(queryContext);
    // Reflect only (internal opt): the SQL restricts candidates to memory sources before the limit.
    const sources = opts.memorySourcesOnly === true ? memorySources(this.deps.unverifiedSources) : undefined;
    // A12: set on the BASE context (decode runs before the includePastExpired
    // override, mint after it) and left undefined for the default set so
    // default-set cursors hash byte-identically.
    const baseHardFilterContext: HardFilterContext = {
      ...toHardFilterContext(queryContext),
      ...(sameSet(effectiveSourceTypes, DEFAULT_SEARCH_SOURCE_TYPES) ? {} : { sourceTypes: effectiveSourceTypes }),
      ...(strictScopes !== undefined ? { strictScopes } : {}),
    };

    // Stage 1 (Plan) — pure, no I/O. Always run, even on a cursor-continued
    // page: it's a cheap, deterministic regex classification (never the
    // costly HyDE round-trip), and RankingPolicy needs
    // `isQuestionShapedSeekingQuestions` for every page, not just page 1, to
    // hold spec-search.md's determinism guarantee ("same vector, same corpus
    // state, same context => identical result order, always") across pages.
    // JUDGMENT CALL — see this stage's final report: the cursor's own packed
    // shape (vector/filterHash/after only) has no room for this flag, so it
    // cannot be carried on the cursor without a domain/cursor.ts contract
    // change, which is out of this slice's scope.
    const plan: QueryPlan = this.deps.queryPlanner.plan(query);

    const {
      vector,
      hydeFallback,
      afterMarker,
      includePastExpired,
      resolvedComponents,
      componentsApplied,
      inferenceOutcome,
      cursorRerankApplied,
      cursorRerankTopN,
      lookupRoute,
      extraVectors,
      rewrites,
      requestedExtra,
      rewriteYield,
    } = await this.resolvePageState(query, queryContext, opts, baseHardFilterContext, plan);

    const hardFilterContext: HardFilterContext = { ...baseHardFilterContext, includePastExpired };

    // Stage 3 (Retrieve) — overfetch so ranking has room to reorder.
    // D3: per-field min(configured, lookup constant), so an operator-lowered
    // factor/floor never yields a larger lookup pool than standard.
    const configuredFactor = this.deps.overfetchFactor ?? SEARCH_OVERFETCH_FACTOR;
    const configuredFloor = this.deps.overfetchFloor ?? SEARCH_OVERFETCH_FLOOR;
    const overfetchLimit = computeOverfetchLimit(
      limit,
      lookupRoute ? Math.min(configuredFactor, LOOKUP_OVERFETCH_FACTOR) : configuredFactor,
      lookupRoute ? Math.min(configuredFloor, LOOKUP_OVERFETCH_FLOOR) : configuredFloor,
      this.deps.overfetchCap ?? SEARCH_OVERFETCH_CAP,
    );
    // N+1 arms (A2), each the ORIGINAL queryText with its own vector. Page 1
    // drops a failed extra arm (A3); a continuation page never does (D6).
    const isContinuation = opts.cursor !== undefined;
    const armVectors = [vector, ...extraVectors];
    const settled = await runArms(armVectors.length, (i) =>
      callWithOneRetry(() =>
        this.deps.indexQuery.searchCandidates({
          tenantId: queryContext.tenantId,
          vector: armVectors[i]!,
          queryText: query,
          sourceTypes: effectiveSourceTypes,
          accessLevel: queryContext.accessLevel,
          viewer: queryContext.viewer ?? null,
          viewerGroups: queryContext.viewerGroups ?? [],
          asOf: queryContext.asOf,
          includeSuperseded: queryContext.includeSuperseded,
          includeExpired: hardFilterContext.includeExpired,
          includePastExpired: hardFilterContext.includePastExpired,
          ...(strictScopes !== undefined ? { scopes: strictScopes, scopeMode: "strict" as const } : {}),
          ...(sources !== undefined ? { sources } : {}),
          limit: overfetchLimit,
        }),
      ),
    );
    const primary = settled[0]!;
    if (primary.status === "rejected") {
      throw new SearchUnavailable("indexQuery.searchCandidates failed", primary.reason);
    }
    if (strictScopes !== undefined) {
      // Counted only once retrieval succeeded, so a bad cursor or an unavailable index is not an "applied" strict request.
      try {
        this.deps.onStrictScope?.("applied");
      } catch {
        // telemetry is best-effort
      }
    }
    const armCandidates = [primary.value];
    const usedRewrites: string[] = [];
    for (let i = 1; i < settled.length; i++) {
      const arm = settled[i]!;
      if (arm.status === "rejected") {
        if (isContinuation) {
          throw new SearchUnavailable("indexQuery.searchCandidates failed", arm.reason);
        }
        continue;
      }
      armCandidates.push(arm.value);
      usedRewrites.push(rewrites[i - 1]!);
    }
    const fused = armCandidates.length > 1 ? fuseCandidateArms(armCandidates, overfetchLimit) : undefined;
    const candidates = fused !== undefined ? fused.candidates : armCandidates[0]!;
    const queryArms = armCandidates.length;
    const requestedArms = 1 + requestedExtra;
    // Embed drops happened in resolveVector; retrieval drops in the loop above.
    const droppedEmbedArms = requestedExtra - extraVectors.length;
    const droppedRetrievalArms = extraVectors.length - (queryArms - 1);
    if (droppedEmbedArms + droppedRetrievalArms > 0) {
      // eslint-disable-next-line no-console
      console.warn("search: multi-query arms dropped", { tenantId: queryContext.tenantId, droppedEmbedArms, droppedRetrievalArms });
    }

    // Stage 4 (Rank) — pure, no I/O. Deterministic total order.
    const rankingContext: RankingContext = {
      asOf: queryContext.asOf,
      callerScopes: queryContext.scopes,
      callerEnvironment: queryContext.environment,
      callerRegion: queryContext.region,
      callerComponents: resolvedComponents,
      isQuestionSeekingQuery: plan.isQuestionShapedSeekingQuestions,
    };
    const ranked = this.deps.rankingPolicy.rank(candidates, rankingContext);

    // Stage 4.5 (Rerank) — runs on EVERY page (cursor or not), same as
    // stages 3/4 above; not special-cased to page 1. `scorePairs` is a pure
    // function of (query, candidate text) with no randomness, so
    // recomputing it per page reproduces byte-identical ordering and
    // `isAfterMarker` below needs no changes to correctly find the
    // continuation point. Only ever demotes (never boosts) — the caller's
    // total order is still `compareScoredResults`'s "final_score desc, ref
    // asc" after this stage, via `applyRerankScores`'s own full re-sort.
    //
    // `after.score` was minted in whichever scale THAT page's rerank outcome
    // produced (cursor.ts's `DecodedCursor.rerankApplied` doc comment), and
    // reranking is a port call that can independently succeed or fall back
    // on every page (timeout, concurrency cap, thrown error) — so this
    // page's outcome is not guaranteed to match the cursor's mint-time one
    // even though `scorePairs` itself is a pure function. When the cursor
    // was minted with reranking NOT applied (`cursorRerankApplied ===
    // false`), `forceSkip` below deterministically keeps this page in the
    // SAME (plain) scale too — no port call needed to know that in advance,
    // and never a reason to reject the cursor in this direction (plan-audit
    // finding, fixed 2026-08-13: skipping a would-have-succeeded rerank
    // costs only ranking quality on this one page, never a scale mismatch).
    const forceSkip = cursorRerankApplied === false;
    // A continuation page whose cursor was minted with reranking APPLIED
    // must still attempt it even if `rerankEnabled` has since been flipped
    // off — otherwise the documented "single env var flip, zero risk"
    // rollback story (spec-search.md) hard-breaks every in-flight paginated
    // agent loop with `InvalidCursorError` the instant an operator disables
    // the flag (code-review finding, fixed 2026-08-13). `rerankEnabled` only
    // ever gates whether a NEW (page-1) session starts reranking at all;
    // it never interrupts a session already relying on the blended scale.
    // This does not weaken the kill switch's incident-response value: the
    // per-call timeout/fallback/capacity-cap safety net in `rerank` below
    // still applies unconditionally, so a genuinely unhealthy reranker still
    // degrades this page exactly as it would have before the flag flip.
    const mustAttemptDespiteDisabled = cursorRerankApplied === true;
    const rerankResult = await this.rerank(query, ranked, forceSkip, mustAttemptDespiteDisabled);

    // The opposite direction (cursor minted with reranking APPLIED, but this
    // page's own attempt — after `rerank`'s one capacity-exceeded retry —
    // still didn't apply) has no such deterministic fix: comparing
    // `afterMarker.score` against `reranked` scores across two different
    // scales would silently duplicate or skip results (rather than fail
    // loudly), so it's still caught here, the same way a hard-filter-context
    // mismatch already is, before it ever reaches `isAfterMarker`.
    assertRerankScaleConsistent(cursorRerankApplied, rerankResult.rerank.applied);
    // Companion check, cursor.ts's `assertRerankWindowConsistent` (code-review
    // finding, fixed 2026-08-13): `rerankApplied` alone pins the scale
    // FAMILY, not which of two differently-windowed blended scales — a
    // config change or rolling deploy mid-session could otherwise still
    // silently misalign pagination even though both pages say "applied".
    // Must be the WINDOW ACTUALLY BLENDED (`rerankResult.windowSize`, i.e.
    // `min(configured rerankTopN, this page's candidate pool size)`), not the
    // raw configured value — a candidate-pool-size change between mint and
    // continuation (unrelated to any config change) shrinks/grows the actual
    // window even when the config value itself never moves, and comparing
    // the raw config value on both sides silently missed that (code-review
    // finding, fixed 2026-08-13).
    const actualRerankTopN = rerankResult.windowSize;
    if (rerankResult.rerank.applied && actualRerankTopN !== undefined) {
      assertRerankWindowConsistent(cursorRerankTopN, actualRerankTopN);
    }

    // Keyset continuation: skip everything up to and including the cursor's
    // `after` marker (not an offset — spec-search.md "Pagination").
    const reranked = rerankResult.results;
    const startIndex =
      afterMarker === undefined ? 0 : reranked.findIndex((item) => isAfterMarker(item, afterMarker));
    const remaining = startIndex === -1 ? [] : reranked.slice(startIndex);
    const page = remaining.slice(0, limit);
    const hasMore = remaining.length > limit;

    // Stage 5 (Relate) — only if include_related; exactly ONE batched call,
    // never N per-hit calls (rule 12).
    // Profile pointers run alongside it (same refs, independent), so a slow lookup adds at most its own timeout, not a stage.
    const [resultsWithRelated, profilePointers, sourceMarks] = await Promise.all([
      this.attachRelatedEntities(page, queryContext, opts.includeRelated),
      lookupProfilePointers(
        this.deps.conventionsPointers,
        queryContext.tenantId,
        queryContext.accessLevel,
        page.map((item) => item.ref),
        { timeoutMs: this.deps.conventionsPointerTimeoutMs, onFailure: this.deps.onConventionsPointerFailure },
      ),
      this.lookupSources(queryContext.tenantId, queryContext.viewer ?? null, queryContext.viewerGroups ?? [], page.map((item) => item.ref)),
    ]);
    const markedResults =
      sourceMarks.marks.size === 0
        ? resultsWithRelated
        : resultsWithRelated.map((item) => ({ ...item, ...sourceMarks.marks.get(refMarkKey(item.ref)) }));
    if (strictScopes !== undefined && !isContinuation && page.length === 0) {
      try {
        this.deps.onStrictScopeEmptyResult?.();
      } catch {
        // telemetry is best-effort
      }
    }
    const scoped = this.annotateScopes(markedResults, queryContext);
    const injected = this.annotateInjections(scoped?.results ?? markedResults, sourceMarks.sources);
    // Evidence is a first-page-only, read-only signal over the PRE-policy pool (INV-E4, E5, E6).
    const evidence = isContinuation ? undefined : this.annotateEvidence(candidates, queryContext, queryArms, scoped?.inScopeCount, hardFilterContext.includeExpired || hardFilterContext.includePastExpired);
    // Raw per-result sources ("" when unresolved: summaries/communities); the composition root buckets them into a closed label set.
    if (this.deps.onResultSources !== undefined) {
      try {
        this.deps.onResultSources(markedResults.map((item) => sourceMarks.sources.get(refMarkKey(item.ref)) ?? ""));
      } catch (error) {
        console.error("search: onResultSources callback failed (observation dropped)", error);
      }
    }

    // Stage 6 (Assemble) — pure. Top `limit` results, nextCursor iff more remain.
    const nextCursor = this.buildNextCursor({
      hasMore,
      page,
      vector,
      hardFilterContext,
      resolvedComponents,
      componentsApplied,
      rerankApplied: rerankResult.rerank.applied,
      rerankTopN: actualRerankTopN,
      queryHash: computeQueryHash(query),
      lookupRoute,
      rewrites: usedRewrites,
    });

    const result: SearchResult = {
      results: injected?.results ?? scoped?.results ?? markedResults,
      nextCursor,
      ...(scoped !== undefined ? { inScopeCount: scoped.inScopeCount } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(profilePointers !== undefined ? { profilePointers } : {}),
      plan: {
        strategy: lookupRoute ? "raw" : plan.strategy,
        // Present only with routing on, so the flag-off plan is byte-identical.
        ...(this.deps.adaptiveRouting === true ? { route: plan.route } : {}),
        hydeFallback,
        ...(fused !== undefined ? { armWins: fused.armWins, rowArms: rowArmsFor(fused, resultsWithRelated) } : {}),
        rerank: rerankResult.rerank,
        inference: {
          outcome: inferenceOutcome,
          widened: hardFilterContext.includePastExpired,
          componentsApplied,
        },
      },
    };

    // `onQueryOutcome` — once per execute, at return time (plan-workstream-2.md
    // Phase 5). `isFirstPage` is cursor-absence: a continuation page returning
    // nothing is pagination ending, not a coverage gap, and must never be
    // counted as one. `topScore` is the page's top final score —
    // `resultsWithRelated` preserves `reranked`'s deterministic
    // final_score-desc total order (stage 4's `rank` / `applyRerankScores`'s
    // full re-sort), so the first element IS the top score; `null` only when
    // the page is empty. Emission is best-effort (`emitQueryOutcome`): a
    // throwing callback must never fail the search.
    this.emitQueryOutcome({
      query,
      tenantId: queryContext.tenantId,
      isFirstPage: opts.cursor === undefined,
      resultCount: result.results.length,
      topScore: result.results[0]?.score ?? null,
      durationMs: Date.now() - startedAtMs,
      hydeFallback,
      inferenceOutcome,
      rerankOutcome: rerankResult.outcome,
      resultCountBySourceType: countBySourceType(result.results),
      // "off" whenever routing is off, whatever the classifier computed (D8).
      route: this.deps.adaptiveRouting === true ? plan.route : "off",
      classifiedRoute: plan.route,
      queryArms,
      requestedArms,
      droppedEmbedArms,
      droppedRetrievalArms,
      ...(rewriteYield !== undefined ? { rewriteYield } : {}),
    });

    return result;
  }

  /**
   * Phase 2 (INV-S11, fail closed): the strict scope set for this request, or `undefined` when not strict. A strict request
   * that cannot be honoured throws `StrictScopeError` BEFORE any retrieval, so it can never return an unscoped result.
   */
  private resolveStrictScopes(queryContext: QueryContext): string[] | undefined {
    if (queryContext.scopeMode !== "strict") return undefined;
    const reject = (reason: "flag_off" | "empty" | "invalid", message: string): never => {
      try {
        if (reason === "flag_off") this.deps.onStrictScope?.("rejected_flag_off");
        if (reason === "invalid") this.deps.onStrictScope?.("rejected_invalid");
        if (reason === "empty") this.deps.onStrictScopeEmpty?.();
      } catch {
        // telemetry is best-effort
      }
      throw new StrictScopeError(reason, message);
    };
    if (this.deps.scopeFeaturesEnabled !== true) {
      return reject("flag_off", "scope_mode 'strict' is unavailable: SEARCH_SCOPE_FEATURES_ENABLED is off");
    }
    const scopes = [...new Set(queryContext.scopes ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (scopes.length === 0) {
      return reject("empty", "scope_mode 'strict' requires a non-empty scopes set (explicit or the credential default)");
    }
    if (scopes.length > STRICT_SCOPE_MAX_ENTRIES || scopes.some((tag) => tag.length === 0 || tag.length > STRICT_SCOPE_MAX_LENGTH)) {
      return reject("invalid", `scope_mode 'strict' accepts at most ${STRICT_SCOPE_MAX_ENTRIES} scopes of 1-${STRICT_SCOPE_MAX_LENGTH} characters`);
    }
    return scopes;
  }

  /**
   * Scope annotator (plan-rag-gaps-2026-12.md Phase 1, INV-O1): an independent step with its own switch. A throw leaves the
   * page unannotated, counts `search_annotation_degraded_total{annotation="scope"}` and logs one warn (no query text); the
   * search itself never fails over it.
   */
  private annotateScopes(page: ScoredResult[], queryContext: QueryContext): ReturnType<typeof annotateScope> {
    if (this.deps.scopeFeaturesEnabled !== true) return undefined;
    try {
      const annotation = annotateScope(page, queryContext.scopes);
      if (annotation?.outcome !== undefined) this.emitScopeOutcome(annotation.outcome, queryContext.tenantId);
      return annotation;
    } catch (error) {
      console.warn("search: scope annotation degraded to absent", { annotation: "scope", error: error instanceof Error ? error.name : "unknown" });
      try {
        this.deps.onAnnotationDegraded?.("scope");
      } catch {
        // telemetry is best-effort
      }
      return undefined;
    }
  }

  /**
   * Evidence annotator (plan-rag-gaps-2026-12.md Phase 4, INV-O1): independent step with its own mode. Returns the wire object
   * only in `expose`; `observe` reports through `onEvidence` alone. A throw drops the annotation, counts
   * `search_annotation_degraded_total{annotation="evidence"}` and logs one warn (no query text); the search never fails over it.
   */
  private annotateEvidence(
    candidates: readonly CandidateHit[],
    queryContext: QueryContext,
    queryArms: number,
    inScopeCount: number | undefined,
    includeHistory: boolean,
  ): { level: EvidenceAssessment["level"]; reasons: EvidenceAssessment["reasons"] } | undefined {
    const { mode } = resolveEvidenceMode(this.deps.evidenceMode ?? "off", this.deps.evidenceFloor);
    if (mode === "off") return undefined;
    try {
      const assessment = assessEvidence({
        candidates,
        includeHistory,
        asOf: queryContext.asOf,
        retrieval: this.deps.hybridRetrieval === true ? "hybrid" : queryArms > 1 ? "multi_query" : "dense",
        floor: this.deps.evidenceFloor,
        inScopeCount,
      });
      try {
        this.deps.onEvidence?.(assessment);
      } catch {
        // telemetry is best-effort: a broken counter must neither fail the search nor drop the annotation
      }
      return mode === "expose" ? { level: assessment.level, reasons: assessment.reasons } : undefined;
    } catch (error) {
      console.warn("search: evidence annotation degraded to absent", { annotation: "evidence", error: error instanceof Error ? error.name : "unknown" });
      try {
        this.deps.onAnnotationDegraded?.("evidence");
      } catch {
        // telemetry is best-effort
      }
      return undefined;
    }
  }

  /**
   * Injection annotator (plan-rag-gaps-2026-12.md Phase 5, INV-O1): independent step with its own switch. Scans the content already in
   * hand (no extra lookup). A throw leaves the page unflagged, counts `search_annotation_degraded_total{annotation="injection"}` and logs one
   * warn (no content or query text); the search itself never fails over it. Kinds go to the log only.
   */
  private annotateInjections(page: ScoredResult[], sources: ReadonlyMap<string, string>): ReturnType<typeof annotateInjection> {
    if (this.deps.injectionAnnotationEnabled !== true) return undefined;
    const startedAt = performance.now();
    try {
      const annotation = annotateInjection(page, sources, this.deps.injectionDetector, this.deps.onInjectionScanned);
      this.emitScanDuration(performance.now() - startedAt);
      if (annotation !== undefined) this.emitInjections(annotation.flagged);
      return annotation;
    } catch (error) {
      console.warn("search: injection annotation degraded to absent", { annotation: "injection", error: error instanceof Error ? error.name : "unknown" });
      try {
        this.deps.onAnnotationDegraded?.("injection");
      } catch {
        // telemetry is best-effort
      }
      return undefined;
    }
  }

  /**
   * Source lookup for marking and/or the counters' source label. Marking fails closed (an unmarked agent note must never be returned), but
   * when marking is off the lookup only feeds a label: a failure then degrades that label to "" (bucket "other"), counted, never the search.
   */
  private async lookupSources(tenantId: string, viewer: string | null, viewerGroups: readonly string[], refs: readonly Ref[]): ReturnType<typeof lookupSourceMarks> {
    const injectionLabel = this.deps.injectionAnnotationEnabled === true && this.deps.onInjectionSuspected !== undefined;
    const needSources = this.deps.onResultSources !== undefined || injectionLabel;
    try {
      return await lookupSourceMarks(this.deps.unverifiedSources, tenantId, viewer, viewerGroups, refs, needSources);
    } catch (error) {
      if (!needSources || (this.deps.unverifiedSources?.origins.size ?? 0) > 0) throw error;
      console.warn("search: source label lookup degraded to unknown", { annotation: "injection", error: error instanceof Error ? error.name : "unknown" });
      // Only the injection counter's label is at stake when injection annotation is off (the result-source counter just buckets "other"), so
      // do not report an injection degrade the operator could not act on.
      if (injectionLabel) {
        try {
          this.deps.onAnnotationDegraded?.("injection");
        } catch {
          // telemetry is best-effort
        }
      }
      return { marks: new Map(), sources: new Map() };
    }
  }

  private emitScanDuration(durationMs: number): void {
    try {
      this.deps.onInjectionScanDuration?.("search", durationMs);
    } catch {
      // telemetry is best-effort
    }
  }

  private emitInjections(flagged: readonly InjectionFlag[]): void {
    try {
      for (const flag of flagged) this.deps.onInjectionSuspected?.(flag);
      console.info("search.injection_suspected", { count: flagged.length, flagged: flagged.map((f) => ({ ref: `${f.ref.type}:${f.ref.id}`, kinds: f.kinds })) });
    } catch {
      // telemetry is best-effort: a broken counter must neither fail the search nor drop the annotation
    }
  }

  private emitScopeOutcome(outcome: ScopeAnnotationOutcome, tenantId: string): void {
    try {
      this.deps.onScopeAnnotation?.(outcome);
      if (outcome === "none_in_scope") console.info("search: no returned hit is in the caller's scope", { tenantId });
    } catch {
      // telemetry is best-effort: a broken counter must neither fail the search nor drop the annotation
    }
  }

  /**
   * `onQueryOutcome`'s single emission point. Try/catch-wrapped, mirroring
   * `InstrumentedChatModel.safeEmit`'s posture
   * (packages/llm-provider/src/chat-model/instrumented.ts): telemetry is
   * best-effort — a broken callback degrades to one dropped observation plus
   * an error log, never a failed search. Unset callback is a plain no-op.
   */
  private emitQueryOutcome(outcome: SearchQueryOutcome): void {
    if (this.deps.onQueryOutcome === undefined) {
      return;
    }
    try {
      this.deps.onQueryOutcome(outcome);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("search: onQueryOutcome callback failed (observation dropped)", error);
    }
  }

  /**
   * Resolves the vector/context state for this page — either decoded from a
   * continuation cursor (pages 2+, no re-embed, no re-inference) or freshly
   * computed via `resolveVector` + `mergeInferredQueryContext` (page 1).
   * Extracted out of `execute` purely to keep that method's branching flat;
   * see `execute`'s own inline comments (still there, on the call site's
   * former branch) for why each field resolves the way it does.
   */
  private async resolvePageState(
    query: string,
    queryContext: QueryContext,
    opts: SearchOpts,
    baseHardFilterContext: HardFilterContext,
    plan: QueryPlan,
  ): Promise<{
    vector: number[];
    hydeFallback: boolean;
    afterMarker: CursorAfter | undefined;
    includePastExpired: boolean;
    resolvedComponents: string[] | undefined;
    componentsApplied: boolean;
    inferenceOutcome: InferenceOutcome;
    cursorRerankApplied: boolean | undefined;
    cursorRerankTopN: number | undefined;
    /** True iff this page's pool uses the lookup overfetch tuple (D3). */
    lookupRoute: boolean;
    /** Extra-arm vectors (parallel to `rewrites`); empty = single-arm search. */
    extraVectors: number[][];
    /** Rewrite texts behind `extraVectors` (page 1: the arms that embedded). */
    rewrites: string[];
    /** Extra arms asked for (page 1: valid rewrites received, before embed drops). */
    requestedExtra: number;
    /** Page 1 with multi-query on and a successful rewriter call only; see `RewriteYield`. */
    rewriteYield: RewriteYield | undefined;
  }> {
    if (opts.cursor !== undefined) {
      const decoded = decodeCursorForContext(opts.cursor, baseHardFilterContext);
      // See `DecodedCursor.queryHash`'s doc comment: stage 4.5's reranker
      // re-scores every page against whatever `query` string THIS call
      // passes, so a cursor replayed alongside a different query text must
      // be rejected here — before `isAfterMarker` walks a candidate order
      // computed against a query the cursor was never minted for.
      assertQueryConsistent(decoded.queryHash, computeQueryHash(query));
      // D6: honor carried rewrites only up to the server-side cap, rejected
      // before any embed or retrieval call (no amplification from forged cursors).
      const cap = this.deps.multiQueryContinuationMax ?? this.deps.multiQueryRewrites ?? 0;
      if (decoded.rewrites.length > cap) {
        throw new InvalidCursorError(`cursor carries ${decoded.rewrites.length} rewrites, above the cap of ${cap}`);
      }
      // A failed re-embed is SearchUnavailable, never a silent drop (D6).
      const extraVectors = await Promise.all(decoded.rewrites.map((text) => this.embedOrThrow(text)));
      return {
        vector: decoded.vector,
        hydeFallback: false,
        afterMarker: decoded.after,
        includePastExpired: decoded.includePastExpired,
        // Reuses whatever page 1 actually ranked with (cursor-carried,
        // Decision D3 Assumption A8) so a component demoted below the
        // page-1 cutoff isn't rescored under different weights and skipped
        // by isAfterMarker on later pages; falls back to the caller's own
        // components only for a pre-this-field cursor that never carried
        // any (component-less mint, or minted before this change).
        resolvedComponents: decoded.components ?? queryContext.components,
        componentsApplied: decoded.componentsInferred,
        inferenceOutcome: "nothing",
        cursorRerankApplied: decoded.rerankApplied,
        cursorRerankTopN: decoded.rerankTopN,
        // From the cursor only, never from the current switch or the
        // recomputed route (D3): a restart flipping the flag between pages
        // must not change the pool.
        lookupRoute: decoded.route === "lookup",
        extraVectors,
        rewrites: decoded.rewrites,
        requestedExtra: decoded.rewrites.length,
        rewriteYield: undefined,
      };
    }

    const lookupRoute = this.deps.adaptiveRouting === true && plan.route === "lookup";
    const embedded = await this.resolveVector(query, queryContext, plan, lookupRoute, opts.noQueryRewrite === true);
    const merged = mergeInferredQueryContext({
      includeExpired: queryContext.includeExpired,
      components: queryContext.components,
      inferredContext: embedded.inferredContext,
    });
    return {
      vector: embedded.vector,
      hydeFallback: embedded.hydeFallback,
      afterMarker: undefined,
      includePastExpired: merged.includePastExpired,
      resolvedComponents: merged.components,
      componentsApplied: merged.componentsInferred,
      inferenceOutcome: embedded.inferenceOutcome,
      cursorRerankApplied: undefined,
      cursorRerankTopN: undefined,
      lookupRoute,
      extraVectors: embedded.extraVectors,
      rewrites: embedded.rewrites,
      requestedExtra: embedded.requestedExtra,
      rewriteYield: embedded.rewriteYield,
    };
  }

  /**
   * Stage 5 (Relate). Exactly ONE batched call, never N per-hit calls (rule
   * 12). Degrades to `page` unmodified (relatedEntities omitted) on any
   * failure — spec-search.md's degradation table — since related-expansion
   * is enrichment of an answer, not the answer.
   */
  private async attachRelatedEntities(
    page: ScoredResult[],
    queryContext: QueryContext,
    includeRelated: boolean | undefined,
  ): Promise<ScoredResult[]> {
    if (includeRelated !== true || page.length === 0) {
      return page;
    }
    const refs = page.map((result) => result.ref).filter(isRelatableRef);
    if (refs.length === 0) {
      return page;
    }
    try {
      const relatedMap = await callWithOneRetry(() =>
        this.deps.indexQuery.relatedEntitiesFor({
          tenantId: queryContext.tenantId,
          refs: refs satisfies RelatedEntitiesForRequest["refs"],
          accessLevel: queryContext.accessLevel,
          viewer: queryContext.viewer ?? null,
          viewerGroups: queryContext.viewerGroups ?? [],
        }),
      );
      return page.map((result) => ({
        ...result,
        relatedEntities: relatedMap[result.ref.id],
      }));
    } catch {
      return page;
    }
  }

  /** Stage 6 (Assemble)'s `nextCursor` — `undefined` unless there's a next page. */
  private buildNextCursor(params: {
    hasMore: boolean;
    page: ScoredResult[];
    vector: number[];
    hardFilterContext: HardFilterContext;
    resolvedComponents: string[] | undefined;
    componentsApplied: boolean;
    rerankApplied: boolean;
    rerankTopN: number | undefined;
    queryHash: string;
    lookupRoute: boolean;
    rewrites: string[];
  }): string | undefined {
    const {
      hasMore,
      page,
      vector,
      hardFilterContext,
      resolvedComponents,
      componentsApplied,
      rerankApplied,
      rerankTopN,
      queryHash,
      lookupRoute,
      rewrites,
    } = params;
    if (!hasMore) {
      return undefined;
    }
    const last = page[page.length - 1];
    if (last === undefined) {
      return undefined;
    }
    return encodeCursor(vector, computeFilterHash(hardFilterContext), { score: last.score, ref: last.ref }, {
      includePastExpired: hardFilterContext.includePastExpired,
      components: resolvedComponents,
      componentsInferred: componentsApplied,
      rerankApplied,
      rerankTopN: rerankApplied ? rerankTopN : undefined,
      queryHash,
      ...(lookupRoute ? { route: "lookup" as const } : {}),
      ...(rewrites.length > 0 ? { rewrites } : {}),
    });
  }

  /**
   * Stage 4.5 (Rerank). Only calls the port when `rerankEnabled === true`;
   * otherwise records `"disabled"` and makes no port call at all. On ANY
   * failure — timeout, thrown error, or a `rawScores` length/finiteness
   * mismatch — falls back to `ranked` UNMODIFIED and records `"fallback"`:
   * Search must never fail because reranking did, the same posture the
   * Degradation table already states for HyDE.
   *
   * `forceSkip` (set by `execute` iff this is a cursor-continuation page
   * whose mint-time `rerankApplied` was `false`) skips the port call
   * entirely, without even trying — deterministically keeping this page's
   * scale identical to the cursor's, at the cost of ranking quality on this
   * one page only, never a scale mismatch (plan-audit finding, fixed
   * 2026-08-13).
   *
   * `mustAttemptDespiteDisabled` (set by `execute` iff this is a
   * cursor-continuation page whose mint-time `rerankApplied` was `true`)
   * bypasses the `rerankEnabled !== true` short-circuit below — the mirror
   * of `forceSkip`, for the opposite direction. Without it, disabling
   * `SEARCH_RERANK_ENABLED` mid-session would flip every such page's outcome
   * to `"disabled"`, and `assertRerankScaleConsistent` in `execute` would
   * hard-reject it, contradicting the documented "single env var flip, zero
   * risk" rollback story (code-review finding, fixed 2026-08-13). This still
   * costs nothing extra when the reranker itself is unhealthy: the
   * timeout/fallback/capacity-cap handling below is unconditional, so an
   * actually-struggling reranker still degrades this page to "fallback"
   * exactly as before.
   *
   * The reranker's own concurrency cap (`RerankerCapacityExceededError`,
   * thrown by `@knowhow/reranking`'s `BoundedConcurrencyReranker` when wired
   * at the composition root) gets exactly ONE short-delay retry — unlike a
   * timeout or a model crash, capacity contention is genuinely transient and
   * CAN resolve differently a few milliseconds later once another in-flight
   * `scorePairs` call settles. This matters most for a cursor-continuation
   * page whose mint-time outcome was `applied: true`: without the retry, an
   * unrelated concurrent search briefly saturating the shared cap would
   * otherwise flip this page to `applied: false` and `execute`'s
   * rerank-outcome-mismatch check (below, in `execute`) would hard-fail the
   * whole page with `InvalidCursorError` for a reason that has nothing to do
   * with the query itself.
   */
  private async rerank(
    query: string,
    ranked: ScoredResult[],
    forceSkip: boolean,
    mustAttemptDespiteDisabled: boolean,
  ): Promise<{ results: ScoredResult[]; rerank: RerankApplication; outcome: RerankOutcome; windowSize?: number }> {
    if (this.deps.rerankEnabled !== true && !mustAttemptDespiteDisabled) {
      return this.rerankOutcomeResult("disabled", ranked);
    }

    if (forceSkip) {
      // Distinct from a real degradation (code-review finding, fixed
      // 2026-08-13): no port call was even attempted, so this must not be
      // counted as "fallback" in search_rerank_total or reported as
      // fallback: true on the wire — see RerankOutcome's doc comment.
      return this.rerankOutcomeResult("skipped", ranked);
    }

    // Nothing to rerank — skip straight past the port call (and the
    // MemoizingReranker cache-key hashing / BoundedConcurrencyReranker
    // semaphore bookkeeping every layer in front of it would otherwise pay
    // on the way to XenovaReranker's own `candidates.length === 0` check)
    // rather than reaching that same short-circuit only after every outer
    // decorator's scaffolding already ran (code-review finding, fixed
    // 2026-08-13). Same "applied" outcome `attemptRerank` would have
    // produced for an empty window (a trivial, vacuously successful blend).
    if (ranked.length === 0) {
      return this.rerankOutcomeResult("applied", ranked);
    }

    const rerankTopN = this.deps.rerankTopN ?? DEFAULT_RERANK_TOP_N;
    const window = ranked.slice(0, rerankTopN);
    const texts = window.map((result) => result.content);

    // One batched call over every candidate's content (architecture rule
    // 12 — never N per-candidate calls). Deliberately NOT wrapped in
    // `callWithOneRetry`: that helper exists for idempotent REMOTE reads
    // (retry.ts's own header comment — "cross-module port calls are
    // handled like remote calls"), where a second attempt might succeed
    // where the first hit transient network trouble. `scorePairs` is a
    // pure, deterministic, local, CPU-bound function of (query, candidate
    // text) — a timeout or a model crash will not resolve differently on a
    // second attempt, so a generic retry would only burn another full
    // tokenize+inference pass for the same outcome, AND would have silently
    // shared this single `rerankTimeoutMs` budget with the first attempt —
    // starving the "retry" of the fresh timeout window a remote read's
    // retry is meant to get (plan-audit finding, fixed 2026-08-13).
    // `RerankerCapacityExceededError` is the one exception (see this
    // method's own docstring) and gets its own narrow, bounded retry below
    // instead of going through that shared helper.
    try {
      return await this.attemptRerank(query, texts, ranked);
    } catch (error) {
      if (error instanceof RerankerCapacityExceededError) {
        try {
          await sleep(RERANK_CAPACITY_RETRY_DELAY_MS);
          return await this.attemptRerank(query, texts, ranked);
        } catch {
          // Still no capacity (or a different failure entirely) — fall
          // through to the generic fallback below, same as any other
          // rerank failure.
        }
      }
      return this.rerankOutcomeResult("fallback", ranked);
    }
  }

  /** Derives `onRerankOutcome`'s callback argument, the returned
   * `RerankApplication`, AND (plan-workstream-2.md Phase 5) the raw
   * `RerankOutcome` carried back up to `execute` for `onQueryOutcome`'s
   * `rerankOutcome` field, from one `RerankOutcome` value, so every branch
   * above writes the outcome exactly once instead of a callback literal and
   * an object literal that could silently drift apart (see `RerankOutcome`'s
   * own doc comment in dtos.ts). */
  private rerankOutcomeResult(
    outcome: RerankOutcome,
    results: ScoredResult[],
    windowSize?: number,
  ): { results: ScoredResult[]; rerank: RerankApplication; outcome: RerankOutcome; windowSize?: number } {
    this.deps.onRerankOutcome?.(outcome);
    return { results, rerank: rerankApplicationFor(outcome), outcome, windowSize };
  }

  /** One `scorePairs` + blend attempt, isolated so `rerank`'s
   * capacity-exceeded retry can reuse it against the SAME already-sliced
   * `texts` window without duplicating the call/blend logic. */
  private async attemptRerank(
    query: string,
    texts: string[],
    ranked: ScoredResult[],
  ): Promise<{ results: ScoredResult[]; rerank: RerankApplication; outcome: RerankOutcome; windowSize?: number }> {
    // Cooperative cancellation (code-review finding, fixed 2026-08-13): a JS
    // promise keeps running once started regardless of whether anything
    // still awaits it (`BoundedConcurrencyReranker`'s own docstring), so
    // giving up on `withTimeout`'s race alone does not stop the real
    // `scorePairs` work — it just stops THIS call from waiting on it. The
    // `AbortSignal` gives an aborter-aware adapter (`XenovaReranker`,
    // between chunks) a way to actually notice and bail out early, bounding
    // how long a `BoundedConcurrencyReranker` slot stays held after this
    // method has already moved on to its fallback. `controller.abort()`
    // after an already-successful/already-rejected-for-other-reasons call is
    // a harmless no-op — nothing is left checking the signal by then.
    const controller = new AbortController();
    let rawScores: number[];
    try {
      rawScores = await withTimeout(
        this.deps.reranker.scorePairs(query, texts, controller.signal),
        this.deps.rerankTimeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS,
        "Reranker.scorePairs",
      );
    } catch (error) {
      controller.abort();
      throw error;
    }
    const results = applyRerankScores(ranked, texts.length, rawScores);
    return this.rerankOutcomeResult("applied", results, texts.length);
  }

  private async resolveVector(
    query: string,
    queryContext: QueryContext,
    plan: QueryPlan,
    lookupRoute: boolean,
    noQueryRewrite: boolean,
  ): Promise<{
    vector: number[];
    hydeFallback: boolean;
    inferredContext?: InferredQueryContext;
    inferenceOutcome: InferenceOutcome;
    extraVectors: number[][];
    rewrites: string[];
    requestedExtra: number;
    rewriteYield: RewriteYield | undefined;
  }> {
    const none = { extraVectors: [] as number[][], rewrites: [] as string[], requestedExtra: 0, rewriteYield: undefined };
    if (plan.strategy === "raw" || lookupRoute || noQueryRewrite) {
      // D3: a routed lookup skips the planned-path LLM call, which is also
      // what carries query-context inference — knowingly forgone here.
      // Assumption A4 — raw-path (symbol-like) queries get no inference in
      // v1; they never call QueryRewriter at all, so there is nothing to
      // infer from.
      return { vector: await this.embedOrThrow(query), hydeFallback: false, inferenceOutcome: "nothing", ...none };
    }

    const infer = this.deps.inferQueryContext === true;
    // D5: only where a rewriter runs; with routing on, complex queries only.
    const expand =
      (this.deps.multiQueryRewrites ?? 0) > 0 && (this.deps.adaptiveRouting !== true || plan.route === "complex")
        ? this.deps.multiQueryRewrites!
        : 0;
    const rewriterOpts = { ...(infer ? { infer: true } : {}), ...(expand > 0 ? { expand } : {}) };

    // Mandatory raw-embed fallback (normative): on HyDE failure, timeout
    // (draft budget 2s), or an empty hypothetical, fall back to embedding
    // the RAW query, same request. Search must NEVER fail because HyDE did
    // — and, per Decision D3, inference failing never fails the query
    // either; it just silently degrades to "no inference" (`"fallback"`),
    // exactly the same posture.
    try {
      // Called with exactly two args when not inferring — preserves the
      // pre-D3 call shape byte-for-byte for every consumer that hasn't
      // opted into SEARCH_INFER_CONTEXT.
      const rewritten = await withTimeout(
        Object.keys(rewriterOpts).length > 0
          ? this.deps.queryRewriter.hypotheticalAnswer(query, queryContext.tenantId, rewriterOpts)
          : this.deps.queryRewriter.hypotheticalAnswer(query, queryContext.tenantId),
        this.deps.hydeTimeoutMs ?? HYDE_TIMEOUT_MS,
        "QueryRewriter.hypotheticalAnswer",
      );
      if (rewritten.answer.trim().length === 0) {
        throw new Error("QueryRewriter.hypotheticalAnswer returned an empty string");
      }
      // Dropped when the flag is off even if the model emitted it (untrusted
      // output); texts are re-validated and capped at the requested N.
      // Same bounds the cursor decoder enforces (non-string, empty, >300
      // chars), so a minted cursor can never be rejected as malformed on
      // page 2; dedupe is case-insensitive (A4) and also drops the query.
      // Same squash as the enrichment adapter's normalizeRewrites.
      const squash = (t: string): string => t.trim().replace(/\s+/g, " ").toLowerCase();
      const seen = new Set([squash(query)]);
      const texts: string[] = [];
      if (expand > 0) {
        for (const raw of rewritten.rewrites ?? []) {
          if (typeof raw !== "string") continue;
          const text = raw.trim();
          const key = squash(text);
          if (text.length === 0 || text.length > CURSOR_MAX_REWRITE_CHARS || seen.has(key)) continue;
          seen.add(key);
          texts.push(text);
          if (texts.length >= expand) break;
        }
      }
      // An extra arm whose embed fails is dropped on page 1 (A3). Embedded
      // concurrently with the answer so rewrites add no serial latency.
      const [vector, embeds] = await Promise.all([
        this.embedOrThrow(rewritten.answer),
        Promise.allSettled(texts.map(async (t) => this.deps.embedder.embed(t))),
      ]);
      const extraVectors: number[][] = [];
      const rewrites: string[] = [];
      embeds.forEach((e, i) => {
        if (e.status === "fulfilled") {
          extraVectors.push(e.value);
          rewrites.push(texts[i]!);
        }
      });
      return {
        vector,
        extraVectors,
        rewrites,
        requestedExtra: texts.length,
        rewriteYield:
          expand > 0 ? (texts.length >= expand ? ("full" as const) : texts.length > 0 ? ("partial" as const) : ("none" as const)) : undefined,
        hydeFallback: false,
        // SEARCH_INFER_CONTEXT's consumption gate (Decision D3, Assumption
        // A6): dropped here, not just left unrequested in the prompt — a
        // non-strict model can emit `inferredContext` even when it wasn't
        // asked to (layer5-hyde.ts's `parseLayer5Response` parses it
        // unconditionally, defensively, same as any other untrusted LLM
        // field). Without this gate a stray field would silently reactivate
        // widening/ranking-by-components with the flag off, defeating the
        // plan's "flip the env var, no schema involvement" rollback
        // guarantee.
        inferredContext: infer ? rewritten.inferredContext : undefined,
        inferenceOutcome: infer && rewritten.inferredContext !== undefined ? "inferred" : "nothing",
      };
    } catch {
      return {
        vector: await this.embedOrThrow(query),
        hydeFallback: true,
        inferenceOutcome: infer ? "fallback" : "nothing",
        ...none,
      };
    }
  }

  private async embedOrThrow(text: string): Promise<number[]> {
    try {
      return await this.deps.embedder.embed(text);
    } catch (cause) {
      throw new SearchUnavailable("embedder.embed failed", cause);
    }
  }
}

/** Arm index that won each returned row (parallel to `results`), by ref. */
function rowArmsFor(
  fused: { candidates: Array<{ ref: Ref }>; winningArms: number[] },
  results: Array<{ ref: Ref }>,
): number[] {
  const key = (ref: Ref): string => `${ref.type}:${ref.id}`;
  const armByRef = new Map(fused.candidates.map((c, i) => [key(c.ref), fused.winningArms[i]!]));
  return results.map((r) => armByRef.get(key(r.ref)) ?? -1);
}
