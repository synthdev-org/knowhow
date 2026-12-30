// Plain DTOs for the `Query` port's use-case-level shapes that neither
// `search/domain` nor `indexing/` already declares (architecture rule 10 —
// only plain data crosses a port). `ScoredResult`/`NotFound`/
// `AmbiguousReference` are reused verbatim from `search/domain`;
// `ResolvedEntity`/`RelatedEdge` are reused verbatim from `@knowhow/indexing`
// — none of those are redeclared here.
import type { EpistemicStatus, RelatedEdge, ResolvedEntity } from "@knowhow/indexing";

import type { EvidenceLevel, EvidenceReason } from "../domain/evidence.js";
import type { EmbedStrategy, QueryRoute } from "../domain/query-planner.js";
import type { Ref, ScoredResult } from "../domain/ranking-policy.js";

/**
 * `Search`'s third argument (spec-search.md / spec-mcp-server.md "Use-case
 * contracts": `Search(query, queryContext, opts: {includeRelated?, limit?,
 * cursor?})`).
 */
export interface SearchOpts {
  includeRelated?: boolean;
  limit?: number;
  cursor?: string;
  /**
   * Skip every query-rewriting LLM call (HyDE, query-context inference, multi-query rewrites) and
   * embed the raw query. For callers whose query text is not a fresh user question but a stored
   * label that may derive from content under a container indexing policy (wiki `GetPage` titles).
   * Additive, optional; default false.
   */
  noQueryRewrite?: boolean;
  /**
   * INTERNAL, set only by `SynthesizeAnswer`'s reflect path; no wire shape or handler maps it (pinned by a test). Restricts
   * candidate retrieval to memory-origin document sources in the SQL, before the limit, so KB rows cannot crowd notes out.
   * Only ever narrows: the access level and the viewer predicate are unchanged.
   */
  memorySourcesOnly?: boolean;
}

/**
 * `Search`'s return shape verbatim from the frozen contract
 * (`{ results: ScoredResult[], nextCursor?: string }`), plus one additive,
 * non-wire `plan` field for observability only (spec-search.md "Query
 * planning": "The plan (strategy chosen, fallback taken or not) is carried
 * on the result metadata for observability") — `mcp-server/`'s JSON output
 * shape for `knowhow_search` has no such field; this is not part of the
 * frozen wire contract, only of this internal DTO.
 */
/**
 * Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
 * Assumption A6) — query-context inference's per-request outcome, the same
 * result-metadata observability channel `hydeFallback` already established
 * (spec-search.md "Query-context inference health"):
 *   - `"nothing"` — no inference attempt was made this request (flag off,
 *     raw-path query, or a cursor-continuation page that reused the
 *     cursor-carried value instead of re-inferring), OR an attempt was made
 *     and the model simply inferred nothing.
 *   - `"inferred"` — the widened planning call succeeded and returned a
 *     non-empty `inferredContext`.
 *   - `"fallback"` — the widened planning call was attempted but
 *     failed/timed out/returned unparseable output; inference silently
 *     degraded to none (mirrors `hydeFallback`, but specifically for the
 *     inference half of that same call).
 */
export type InferenceOutcome = "inferred" | "nothing" | "fallback";

/**
 * docs/plans/plan-cross-encoder-reranking.md Phase 3 — stage 4.5's
 * per-request outcome, mirroring `hydeFallback`'s plan-metadata convention.
 * The single source of truth for stage 4.5's result: `RerankApplication`
 * (the wire/plan-metadata shape) and `SearchDeps.onRerankOutcome`'s callback
 * argument both derive from one `RerankOutcome` value at each branch in
 * `Search.rerank`/`attemptRerank`, rather than each branch hand-writing both
 * an `onRerankOutcome` string literal and a `RerankApplication` object
 * literal independently — those two were previously free to drift apart if
 * a future branch updated one but not the other (code-review finding, fixed
 * 2026-08-13).
 *
 * `"skipped"` is distinct from `"fallback"` (code-review finding, fixed
 * 2026-08-13): it fires only for `forceSkip` — a cursor-continuation page
 * deliberately declining to even attempt the port call, to keep this page's
 * score scale identical to the cursor's mint-time scale. No degradation was
 * observed (no timeout, error, mismatch, or capacity cap), so it must not be
 * counted alongside real reranker failures in `search_rerank_total` or
 * reported as `fallback: true` on the wire — both would misrepresent
 * reranker health.
 */
export type RerankOutcome = "applied" | "fallback" | "disabled" | "skipped";

/**
 * docs/plans/plan-workstream-2.md Phase 5 — `SearchDeps.onQueryOutcome`'s
 * per-execute callback argument, the same optional-callback observability
 * channel `RerankOutcome`/`onRerankOutcome` established for stage 4.5 (this
 * one covers the WHOLE `Search.execute` call, all stages). Fires exactly once
 * per `execute`, at return time (a thrown `SearchUnavailable` etc. never
 * reaches it — there is no outcome to report for a search that failed), so
 * `search_query_duration_ms`/`search_query_outcome_total` (composition-root
 * instruments, apps/server/src/main.ts) count searches, not pipeline stages.
 *
 * Plain data only (architecture rule 10 — this crosses back out of `search/`
 * as an explicit callback argument, and `search/` stays policy-free about
 * what any of it *means*: classification into ok/zero_results/low_score and
 * the score floor are composition-root concerns, never this module's).
 */
export interface SearchQueryOutcome {
  /** The query text exactly as `execute` received it. Never belongs in a
   * metric attribute (spec-llm-observability.md: OTel attributes are
   * operator-visible and not tenant-isolated) — consumers put it in structured
   * logs only. */
  query: string;
  /** The caller's own tenantId (`queryContext.tenantId` verbatim — RLS has
   * already bounded retrieval to this tenant by the time this fires). */
  tenantId: string;
  /** False iff the request carried a cursor — a continuation page is
   * pagination ending, not a coverage gap, so zero-result/low-score coverage
   * signals must count queries (first pages), not exhausted pages. */
  isFirstPage: boolean;
  /** The returned page's result count (0 on a zero-result page). */
  resultCount: number;
  /** The top final score of the returned page (`ScoredResult.score`), or
   * `null` when the page is empty. */
  topScore: number | null;
  /** Whole-`execute` wall time in ms, measured inside `execute` — the single
   * choke point every search path (mcp-server tool, wiki delegation,
   * SynthesizeAnswer) funnels through, so no path needs its own wrapper. */
  durationMs: number;
  /** `SearchResult.plan.hydeFallback` verbatim (this request's own HyDE
   * outcome; always `false` on a cursor-continuation page, which reuses the
   * cursor-carried vector without re-embedding). */
  hydeFallback: boolean;
  /** `SearchResult.plan.inference.outcome` verbatim (Decision D3's
   * query-context inference channel, same effective-value semantics as the
   * plan field). */
  inferenceOutcome: InferenceOutcome;
  /** Stage 4.5's raw `RerankOutcome` — the finer four-value split
   * ("disabled"/"skipped" are distinct from a real "fallback"), NOT the
   * two-boolean `RerankApplication` wire projection, which can't distinguish
   * them. `search_rerank_total{outcome}` already counts per-stage; this field
   * lets the query-level instruments join on it without a second counter. */
  rerankOutcome: RerankOutcome;
  /** plan-workstream-4.md 3a: returned-page result counts per candidate
   * source type (closed four-value set). Optional: fakes and the eval
   * harness build outcomes literally. */
  resultCountBySourceType?: Partial<Record<"chunk" | "proposition" | "summary" | "community", number>>;
  /** plan-workstream-6.md D8: the effective route, `"off"` whenever
   * SEARCH_ADAPTIVE_ROUTING is off. Optional: fakes build outcomes literally. */
  route?: QueryRoute | "off";
  /** The classifier's route regardless of the routing switch, so the would-be
   * route mix is observable before SEARCH_ADAPTIVE_ROUTING is flipped on. */
  classifiedRoute?: QueryRoute;
  /** plan-workstream-6.md D8: arms retrieved (1 + extras used) and requested
   * (1 + valid rewrites); the difference is the dropped-arm count. */
  queryArms?: number;
  requestedArms?: number;
  /** Extra arms lost to an embed failure vs. a retrieval failure on page 1
   * (requested - used = the sum); distinct causes point at different systems. */
  droppedEmbedArms?: number;
  droppedRetrievalArms?: number;
  /** Page 1, multi-query on, rewriter call succeeded: whether the model
   * delivered all, some or none of the valid rewrites asked for. */
  rewriteYield?: RewriteYield;
}

export type RewriteYield = "full" | "partial" | "none";

/**
 * `RerankOutcome`'s wire/plan-metadata projection. `{ applied: true;
 * fallback: false }` iff the reranker's scores were actually blended in;
 * `{ applied: false; fallback: true }` iff reranking was attempted (the flag
 * was on) but degraded to unmodified `ranked` (timeout, thrown error, a
 * rawScores length mismatch, or the concurrency cap); `{ applied: false;
 * fallback: false }` when `SEARCH_RERANK_ENABLED` is off (`"disabled"`) OR a
 * cursor-continuation page deliberately declined to attempt the port call at
 * all (`"skipped"`) — the wire shape can't distinguish those two zero-attempt
 * cases from each other, only from a real `fallback: true` degradation;
 * `search_rerank_total`'s `outcome` label is the finer-grained signal for
 * that. A discriminated union rather than two independent booleans
 * (plan-audit finding, fixed 2026-08-13) — plain `{ applied: boolean;
 * fallback: boolean }` admits an impossible `{ applied: true, fallback: true
 * }` fourth state nothing in this module ever produces, forcing every
 * consumer to re-derive the real tri-state via an `applied ? ... : fallback
 * ? ... : "disabled"` ternary instead of exhaustively narrowing on a value
 * the way `InferenceOutcome` above already does for the sibling `inference`
 * field.
 */
export type RerankApplication = { applied: true; fallback: false } | { applied: false; fallback: boolean };

export interface SearchResult {
  results: ScoredResult[];
  nextCursor?: string;
  /**
   * plan-rag-gaps-2026-12.md Phase 1 (Q4): hits on the RETURNED page whose `scopeMatch` is not `other`. Present only when
   * the caller sent scopes and the scope annotation is on and did not degrade. Additive.
   */
  inScopeCount?: number;
  /**
   * plan-rag-gaps-2026-12.md Phase 4: insufficient-evidence signal, present only on a first page when `SEARCH_EVIDENCE_MODE`
   * resolves to `expose`. Advisory: it never changes `results`, order, `nextCursor` or `hasMore` (INV-E6).
   */
  evidence?: { level: EvidenceLevel; reasons: EvidenceReason[] };
  /**
   * docs/plans/plan-codebase-conventions.md Phase 5 (R23): `"<type>:<id>"` of a returned code hit -> the document id of its
   * container's conventions profile, present only for hits whose profile the caller may retrieve. Absent when the feature
   * is off, no hit has a profile, or the lookup failed. Additive; not part of `ScoredResult`.
   */
  profilePointers?: Record<string, string>;
  plan: {
    strategy: EmbedStrategy;
    /** plan-workstream-6.md — the classifier's route (internal-only; not on the wire). */
    route?: QueryRoute;
    /** plan-workstream-6.md D4: rows each arm won in the fused pool (internal-only; multi-arm only). */
    armWins?: number[];
    /** plan-workstream-6.md D4: per returned row (parallel to `results`), the arm index that won it in the fused pool (multi-arm only). */
    rowArms?: number[];
    /** True iff HyDE was attempted and failed/timed out/returned empty this request. */
    hydeFallback: boolean;
    rerank: RerankApplication;
    /** Decision D3 — inference outcome + whether the past-only temporal
     * widening actually applies to THIS request's results (fresh this
     * request, or reused from a cursor-carried value on a continuation
     * page — either way, the effective value). */
    inference: {
      outcome: InferenceOutcome;
      widened: boolean;
      /** True iff the `components` ranking signal actually applied to THIS
       * request's results came from inference rather than the caller —
       * the components-axis twin of `widened` above (WP5's "inference-widened
       * rate" observability signal covers temporal widening only without
       * this; operators need both to attribute a ranking-quality regression
       * to inference). Same "fresh this request, or reused from a
       * cursor-carried value" effective-value semantics as `widened`. */
      componentsApplied: boolean;
    };
  };
}

/**
 * `GetRelated`'s success shape (spec-mcp-server.md `knowhow_related` output,
 * internal camelCase/`{type,id}`-ref form — `mcp-server/` renders `entity.id`
 * into `entity:<uuid>` at its own boundary, same convention as every other
 * ref in this module). A resolved-but-empty traversal (`related: []`) is a
 * valid, non-`NotFound` value — plan-seams.md seam D.
 */
export interface RelatedResult {
  entity: ResolvedEntity;
  related: RelatedEdge[];
}

/**
 * Every `Inventory` port method's second argument (spec-search.md "Inventory
 * port"; plan-phase-6.md "2. search/ Inventory port (P4)"): paging/window
 * params cross in this DEDICATED arg, never widened onto `QueryContext` —
 * exactly mirroring how `Search`'s own paging (`limit`/`cursor`) rides its
 * separate `SearchOpts` arg above rather than `QueryContext`. `updatedSince`
 * is additive here (`Search`'s `opts` has no such field — the query arm has
 * no notion of "since"; the inventory arm's `ListReq` does).
 */
export interface ListOpts {
  limit: number;
  cursor?: string;
  updatedSince?: string;
}

/**
 * `SynthesizeAnswer`'s resolved citation shape (docs/plans/plan-complete-
 * wiki.md Phase 2) — `citationKey` echoed verbatim from the model's
 * `citedKeys`, `ref`/`title`/`quote`/`trustTier`/`epistemicStatus` resolved
 * back from the SAME `ScoredResult` that produced this citation (the one
 * `SynthesizeAnswer.execute` already retrieved for the model call — never a
 * second `Search`). `wiki/app`'s `Answer` use case (a later phase) maps this
 * down to `Citation[]` directly, field-by-field, the same way `GetPage`
 * already maps `ScoredResult[]` to `PageContent.citations`
 * (get-page.ts:138-148) via the shared `citationFromScoredResult` helper —
 * not reused verbatim here since search/ has no dependency on wiki/'s
 * `Citation` type, but wide enough that `Answer` needs no port call of its
 * own to fill in the remaining fields.
 */
export interface AnswerCitation {
  citationKey: string;
  ref: Ref;
  title: string;
  /** `ScoredResult.matchedExcerpt`, falling back to a truncated `content` —
   * same precedence `citationFromScoredResult` (wiki/app/citations.ts) uses
   * for `GetPage`'s own citations. */
  quote: string;
  trustTier: 1 | 2 | 3 | null;
  epistemicStatus: EpistemicStatus | null;
  /** R20d marking carried from the `ScoredResult` it resolves; present only for an unverified source. */
  unverified?: true;
  origin?: string;
  /** plan-rag-gaps-2026-12.md Phase 5: carried from the `ScoredResult` it resolves; present only when the detector fired (INV-I4, I5). Advisory. */
  injectionSuspected?: true;
}

/**
 * `SynthesizeAnswer`'s return shape (docs/plans/plan-complete-wiki.md Phase
 * 2 — "SynthesizeAnswer search/app use case"). A discriminated union, not a
 * throw-on-failure shape, mirroring `AnswerSynthesisResult`'s own
 * (`@knowhow/enrichment`) discriminated union one level up:
 *   - `"no_results"` — this use case's OWN cheap short-circuit (zero
 *     `Search` results; the LLM is never called), distinct from
 *     `"abstained"`.
 *   - `"abstained"` — covers BOTH the model's own editorial abstain (reason
 *     is the model's `AnswerSynthesisResult.reason`, verbatim) AND this use
 *     case's own pre-model floor / post-model timeout / post-model error
 *     degradations (reason is a fixed sentinel — `"insufficient_sources"` /
 *     `"synthesis_unavailable"` — never the raw provider error). Callers
 *     that need to tell these apart for alerting, not just display, use the
 *     `search_answer_synthesis_total{outcome}` counter's finer
 *     `AnswerSynthesisOutcome` split below instead of this field.
 *   - `"abstained"` with reason `"restricted_sources"` — every retrieved
 *     source belongs to a container whose indexing policy forbids LLM use
 *     (or carries no stamp: fail closed); the model is never called.
 *   - `"answered"` — `citations` resolves every `citedKeys` entry the model
 *     actually used back to its `{ citationKey, ref, title }`.
 */
export type AnswerOutcome =
  // `containsRestricted` is set only for `purpose: "reflect"` (plan-memory-reflect.md D7): true when any shown source is a
  // private note, or when that could not be determined (fail closed). Absent for the wiki's answers.
  | { status: "answered"; answer: string; citations: AnswerCitation[]; containsRestricted?: boolean }
  | { status: "abstained"; reason: string }
  | { status: "no_results" };

/**
 * `search_answer_synthesis_total{outcome}`'s label values (docs/plans/
 * plan-complete-wiki.md Phase 2's new OTel counter) — a finer split than
 * `AnswerOutcome['status']` alone: `"synthesis_failed"` distinctly counts a
 * timeout or thrown-error degradation (both surface to the caller as the
 * SAME `"abstained"` `AnswerOutcome`), kept separate from the model's own
 * editorial abstain (and this use case's own pre-model floor abstain, which
 * are both still just `"abstained"` here) so an LLM-provider outage stays
 * visible in this metric rather than being absorbed into the model's own
 * abstain rate (a `plan-review` finding on the first draft, which had
 * collapsed the two).
 */
export type AnswerSynthesisOutcome = "answered" | "abstained" | "no_results" | "synthesis_failed" | "excluded_by_policy" | "reflect_disabled";

/** Per-call options of `SynthesizeAnswer.execute` (plan-memory-reflect.md D3). Absent = the wiki's unchanged behaviour. */
export interface SynthesizeAnswerOptions {
  /** `"reflect"` selects the memory prompt and ledger call site; memory eligibility and scope are honoured only for it. */
  purpose?: "answer" | "reflect";
  /** The tenant's reflect consent, resolved by the caller per request: memory-origin sources the viewer can read may reach the model. */
  memoryEligible?: boolean;
  /** `"memory"` keeps only memory-origin results (post-retrieval filter; search has no source filter). Default `"all"`. */
  scope?: "memory" | "all";
}
