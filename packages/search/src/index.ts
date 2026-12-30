// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches search/ only through
// these names, never by deep-importing a file under domain/ or adapters/.
//
// This slice (docs/plans/plan-phase-4.md's domain-only slice) adds
// RankingPolicy, QueryPlanner/QueryClassifier/RuleBasedClassifier, the
// cursor codec, and the typed degradation vocabulary — all pure
// `search/domain` logic, no port calls, no I/O. `search/app`'s Search/GetRef/
// GetRelated use cases (which actually call Embedder/QueryRewriter/
// IndexQuery) are a parallel/later stage's work, additive to this barrel.

export type { AccessLevel, HardFilterContext, QueryContext } from "./domain/query-context.js";
export { toHardFilterContext } from "./domain/query-context.js";

export type { EmbedStrategy, QueryClassification, QueryClassifier, QueryPlan, QueryRoute } from "./domain/query-planner.js";
export { QueryPlanner, RuleBasedClassifier } from "./domain/query-planner.js";

export type { RankingContext, RankingWeights, Ref, ScoredResult } from "./domain/ranking-policy.js";
export { DEFAULT_RANKING_WEIGHTS, RankingPolicy } from "./domain/ranking-policy.js";
export type { ScopeMatch } from "./domain/scope-match.js";
export type { ScopeAnnotationOutcome } from "./app/annotate-scope.js";
// plan-rag-gaps-2026-12.md Phase 4: the insufficient-evidence signal (classifier types, mode resolution) and its abstention metrics.
export type { EvidenceAssessment, EvidenceLevel, EvidenceMode, EvidenceReason } from "./domain/evidence.js";
export { EVIDENCE_LEVELS, EVIDENCE_REASONS, resolveEvidenceMode } from "./domain/evidence.js";
export type { AbstentionAtFloor } from "./domain/abstention-metrics.js";
export { abstentionAtFloor, abstentionSweep } from "./domain/abstention-metrics.js";

// compareScoredResults/applyRerankScores (rerank-blend.ts) are deliberately
// NOT re-exported here — every consumer is internal to packages/search
// (search/app's Search class, and rerank-blend.test.ts), reached via a
// direct relative import, never this barrel (architecture.md red flags: "a
// module whose public surface is larger than its actual number of real
// consumers' needs").

export { ARM_CONCURRENCY } from "./app/arms.js";
export { fuseCandidateArms } from "./domain/candidate-fusion.js";
export type { FusionResult } from "./domain/candidate-fusion.js";
export type { CursorAfter, CursorRejectionReason, DecodedCursor, EncodeCursorOptions } from "./domain/cursor.js";
export {
  computeFilterHash,
  CURSOR_VECTOR_DIMENSIONS,
  decodeCursor,
  decodeCursorForContext,
  encodeCursor,
  InvalidCursorError,
} from "./domain/cursor.js";

export type { AmbiguousReference, NotFound } from "./domain/degradation.js";
export { ambiguousReference, IndexQueryUnavailable, NOT_FOUND, SearchUnavailable } from "./domain/degradation.js";

// Retrieval evaluation metrics (docs/plans/plan-workstream-2.md Phase 2) —
// the repo's single shared definition of precision@k / recall@k / MRR /
// NDCG@k: pure domain logic over (ranked labels, relevance judgments).
// tools/golden-set-search-eval.ts deleted its local metric copies in favor
// of these imports (numerically identical verbatim moves), and workstreams
// 3–7 import the same definitions for their own before/after comparisons.
export { ndcgAtK, precisionAtK, recallAtK, reciprocalRank } from "./domain/retrieval-metrics.js";

// app/ — the Search/GetRef/GetRelated use cases (this slice,
// docs/plans/plan-phase-4.md's search/app slice), additive to the
// domain-only exports above. Together these implement the `Query` port
// (`Search`/`GetRef`/`GetRelated`) `spec-mcp-server.md`/`spec-search.md` fix
// verbatim; `search/` owns no adapters, so there is nothing else to export
// here (no `adapters/` barrel section, by design).
export { InvalidRefError, StrictScopeError } from "./app/errors.js";
export { parseDetailRef, parseEntitySelector } from "./app/ref-codec.js";
export { callWithOneRetry } from "./app/retry.js";
export {
  computeOverfetchLimit,
  SEARCH_OVERFETCH_CAP,
  SEARCH_OVERFETCH_FACTOR,
  SEARCH_OVERFETCH_FLOOR,
} from "./app/overfetch.js";
export { TimeoutError, withTimeout } from "@knowhow/timeouts";
export type { ProfilePointerFailure, ProfilePointerLookupPort } from "./app/profile-pointers.js";
export { HYDE_TIMEOUT_MS } from "./app/hyde-timeout.js";
export type {
  AnswerCitation,
  AnswerOutcome,
  AnswerSynthesisOutcome,
  InferenceOutcome,
  ListOpts,
  RelatedResult,
  RerankApplication,
  RerankOutcome,
  SearchOpts,
  SearchResult,
  SynthesizeAnswerOptions,
} from "./app/dtos.js";
export {
  DEFAULT_RERANK_TIMEOUT_MS,
  DEFAULT_RERANK_TOP_N,
  DEFAULT_SEARCH_LIMIT,
  buildSearchSourceTypes,
  DEFAULT_SEARCH_SOURCE_TYPES,
  readSearchSourceTypesFromEnv,
  Search,
  type SearchDeps,
} from "./app/search.js";
export { GetRef, type GetRefDeps, type MarkedDetail } from "./app/get-ref.js";
// plan-rag-gaps-2026-12.md Phase 5: the read-time injection annotator's seam types.
export type { InjectionDetector, InjectionFlag } from "./app/annotate-injection.js";
// R20d consumer-side marking (docs/plans/plan-agent-notes.md Phase 4): the injected unverified-source policy + its lookup port.
export type { HitSourceLookupPort, UnverifiedMark, UnverifiedSourcePolicy } from "./app/source-marking.js";
export { GetRelated, type GetRelatedDeps } from "./app/get-related.js";
// SynthesizeAnswer (docs/plans/plan-complete-wiki.md Phase 2) — backs the
// wiki's opt-in "Ask" experience, additive alongside Search/GetRef/GetRelated.
export {
  ANSWER_SYNTHESIS_TIMEOUT_MS,
  DEFAULT_MIN_ANSWER_SCORE,
  DEFAULT_MIN_ANSWER_SOURCES,
  MEMORY_ORIGINS,
  SynthesizeAnswer,
  type SynthesizeAnswerDeps,
} from "./app/synthesize-answer.js";
// plan-memory-reflect.md Phase 2: reflect's policy gate over SynthesizeAnswer's reflect mode.
export { Reflect, type ReflectAbstainReason, type ReflectCallOutcome, type ReflectDecision, type ReflectDeps, type ReflectDenyReason, type ReflectOutcome, type ReflectPolicyPort } from "./app/reflect.js";

// Inventory port (additive, freeze #6 — docs/plans/plan-phase-6.md "2.
// search/ Inventory port (P4)"; spec-search.md "Inventory port"). Five thin
// pass-throughs to IndexQuery's inventory arm, one class per method
// (mirroring Search/GetRef/GetRelated's existing one-class-per-use-case
// style, per architecture rule 14 — narrow ports, not a god-interface).
// `wiki/`'s `ReconcileStructure` is the sole consumer (out of this slice's
// scope); `mcp-server/` depends only on `Query` above, never `Inventory`.
export { ListDocuments, type ListDocumentsDeps } from "./app/list-documents.js";
export { ListEntities, type ListEntitiesDeps } from "./app/list-entities.js";
export { ListSummaries, type ListSummariesDeps } from "./app/list-summaries.js";
export { ListCommunities, type ListCommunitiesDeps } from "./app/list-communities.js";
export { ListLinks, type ListLinksDeps } from "./app/list-links.js";

// Query-activity read model (spec-activity.md): write/read ports plus the
// in-memory per-tenant rolling-bucket adapter.
export type { QueryActivityReader, QueryActivityRecorder, QueryActivitySample, QueryActivitySnapshot } from "./domain/query-activity.js";
export { InMemoryQueryActivity } from "./adapters/memory/in-memory-query-activity.js";
