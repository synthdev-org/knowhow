// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches indexing/ only through
// these names, never by deep-importing a file under domain/ or adapters/.
//
// This slice (docs/plans/plan-phase-2.md's app/ ingest-use-cases slice) adds
// the four use-case classes plus the single `DocumentIngestService` facade
// implementing the frozen `DocumentIngest` port — additive to the
// domain-only exports and the sibling `adapters/postgres/` slice's exports
// below, both otherwise unchanged.

export type {
  Chunk,
  ChunkWrite,
  CodeContainerContentBatch,
  CodeContainerFile,
  CodeContainerFileContent,
  CodeContainerFileMetadata,
  CodeContainerMetadata,
  CodeContainerRef,
  CodeContainerScope,
  CodeLanguageDistributionEntry,
  CommunityAssignment,
  ContainerProfileHitRef,
  ContainerProfileLookupRequest,
  ContainerProfilePointer,
  ContextDefaults,
  Document,
  DocumentFormat,
  DocumentRef,
  DocumentSourceSummary,
  DocumentWrite,
  EntityExtractionEntityWrite,
  EntityExtractionRelationshipWrite,
  EntityExtractionWrite,
  FactContextWrite,
  GraphNode,
  IndexDocumentInput,
  IndexDocumentResult,
  OffLoopParsedFile,
  OffLoopParseFailure,
  OffLoopParseResult,
  PropositionWrite,
  RaptorMember,
  StoredDocument,
  SummaryWrite,
} from "./domain/dtos.js";

// IndexQuery port DTOs (additive, freeze #4 — docs/plans/plan-phase-4.md;
// shape fixed by spec-search.md). indexing's second public port, distinct
// from the connector-facing DocumentIngest port above (architecture rule 14).
export type {
  CandidateHit,
  ChunkDetail,
  CommunitySummary,
  DetailRefType,
  DocumentDetail,
  DocumentSummary,
  EmbeddableSourceType,
  EntitySummary,
  EpistemicStatus,
  FactContext,
  GetAggregateDetailRequest,
  GetDetailRequest,
  LinkSummary,
  ListReq,
  NeighborsRequest,
  Page,
  PropositionDetail,
  RelatedEdge,
  RelatedEntitiesForRequest,
  RelatedEntitiesForResult,
  ResolveEntityRequest,
  ResolvedEntity,
  SearchCandidatesRequest,
  Sensitivity,
  SummaryArtifactSummary,
  SummaryDetail,
} from "./domain/dtos.js";

// ReconciliationSource / ConflictAdmin DTOs (spec-reconciliation.md, decided/
// implemented; spec-indexing.md's Ports section, verbatim) — additive to the
// IndexQuery DTOs block above. ConflictFlag is also part of CandidateHit/
// ChunkDetail/PropositionDetail/DocumentDetail (already exported above) but
// is exported here in its own right so search/'s and mcp-server/'s wiring
// (and reconciliation/'s and accounts/'s consumers of the two ports below)
// can reference it by name without deep-importing domain/dtos.ts.
export type {
  ConflictDisposition,
  ConflictFlag,
  ConflictStatus,
  ConflictSummary,
  FactWithContent,
} from "./domain/dtos.js";

export { DEFAULT_INGEST_TIMEOUT_MICROS } from "./domain/ports.js";
export type {
  ClusterEngine,
  Chunker,
  CodeAnalysisConfig,
  // CodeAnalysisWorkerRunner/CodeAnalysisWorkerParseInput/
  // CodeResolutionCursorStore (additive, docs/plans/plan-code-ast-
  // analysis.md Phase 4) — indexing-internal ports backing `resolve-cross-
  // file-edges.ts`'s own worker dispatch and incremental cursor, exported so
  // the composition root (and this package's own tests) can reference the
  // same types their Postgres/worker adapters (below) implement — same
  // "indexing-internal port, exported for its adapter + the composition
  // root" convention `RaptorStore`/`ClusterEngine` already establish.
  CodeAnalysisWorkerParseInput,
  CodeAnalysisWorkerRunner,
  CodeContainerReader,
  CodeResolutionCursorStore,
  ContainerProfileLookup,
  ConflictAdmin,
  DocumentCatalog,
  SourceCoverageReader,
  SourceCoverageRequest,
  SourceCoverageRow,
  HitSourceLookup,
  NoteCorpusReader,
  NoteCorpusEntry,
  BeliefDocumentLookup,
  HitSourceLookupRef,
  DocumentCatalogEntry,
  DocumentCatalogExpiredRequest,
  ExpiredDocument,
  GroupNoteRef,
  DocumentCatalogListRequest,
  DocumentIngest,
  DocumentStore,
  DocumentSummaryReader,
  ContainerIndexingPolicyAdmin,
  ContainerIndexingPolicyInput,
  ContainerIndexingPolicyResolver,
  ContainerIndexingPolicyView,
  ProjectPolicyLookup,
  EnrichmentLayerConfigAdmin,
  EnrichmentLayerConfigResolver,
  EnrichmentLayerConfigView,
  MemoryCostingAdmin,
  MemoryCostingResolver,
  MemoryCostingRunRecorder,
  MemoryCostingView,
  GraphStore,
  IndexQuery,
  IndexingActivityCounts,
  IndexingActivityReader,
  IngestDedupStore,
  OffLoopCodeParser,
  ReconciliationSource,
  RaptorStore,
  Tokenizer,
  VectorStore,
} from "./domain/ports.js";

export {
  ContainerSensitivityUnavailableError,
  DocumentNotFound,
  InvalidAssertedAtError,
  InvalidCodeContainerReadError,
  NotImplementedUntilPhase4,
} from "./domain/errors.js";

// IndexQuery's pure hard-filter/scoring logic (additive) — exported per the
// same convention as deriveFactContext/parseAssertedAt below: pure domain
// functions other modules or tests may want directly, not deep-imported.
export {
  baseScoreFromCosineDistance,
  isSensitivityWithinAccess,
  isWithinTemporalWindow,
  qualifiesForStrictScope,
  selectSupportedSourceTypes,
  sensitivityRank,
} from "./domain/index-query-filters.js";

export {
  ITERATIVE_SCAN_MODES,
  parseIterativeScan,
  resolveEfSearch,
  type IterativeScanMode,
} from "./domain/ann-settings.js";

export { parseAssertedAt } from "./domain/asserted-at.js";

export { normalizeContainerKey } from "./domain/container-indexing-policy.js";

// Ingest dedup (docs/plans/plan-workstream-7.md Phase 3): pure fingerprint/decision functions and
// their DTOs, for the composition root's wiring and `onDedupOutcome` instrument.
export {
  bucketDedupSource,
  clampDedupTimeoutMs,
  computeIngestFingerprint,
  contentSha256,
  decideDedup,
  KNOWN_SOURCES as DEDUP_KNOWN_SOURCES,
} from "./domain/dedup.js";
export type {
  DedupDecision,
  DedupIncoming,
  DedupOutcome,
  DedupOutcomeDecision,
  DedupSourceLabel,
  DedupState,
  DedupStampOutcome,
  FingerprintInputs,
} from "./domain/dtos.js";
export {
  aggregateCodeAnalysisBranchCounts,
  determineCodeAnalysisBranch,
  type CodeAnalysisBranch,
  type CodeAnalysisBranchCount,
  type CodeAnalysisBranchLogEvent,
  type CodeDocumentMetadata,
} from "./domain/code-analysis-branch.js";
export { assembleEmbeddingPrefix } from "./domain/prefix.js";
export { deriveFactContext } from "./domain/fact-context.js";

// EnrichmentLayerConfigResolver/EnrichmentLayerConfigAdmin's pure default-
// table function (additive, docs/plans/plan-improve-code-indexing.md Phase
// 2) — exported per the same convention as deriveFactContext above: a pure
// domain function other modules or tests may want directly, not
// deep-imported.
export { defaultEnrichmentLayerConfig, type EnrichmentLayerDefaults } from "./domain/enrichment-layer-defaults.js";

// Layer 2 (additive, plan-phase-5.md "Layer 2 — Propositions") — pure domain
// functions, exported per the same convention as deriveFactContext above.
export {
  derivePropositionFactContext,
  narrowSensitivity,
  type PropositionContextOverlay,
} from "./domain/proposition-context.js";
export { resolveSupersessionTarget, type SupersessionCandidate } from "./domain/supersession-resolution.js";

// Layer 3 (additive, plan-phase-5.md "Layer 3 — RAPTOR summaries") — pure
// domain functions, exported per the same convention as
// derivePropositionFactContext above.
export { EmptySensitivitySetError, maxSensitivity } from "./domain/raptor-sensitivity.js";
export { chooseComponentCount, type ComponentCountOptions } from "./domain/clustering/component-count.js";
export { fitGmm, type FitGmmOptions } from "./domain/clustering/gmm.js";
export { membershipToClusters } from "./domain/clustering/membership.js";

// Layer 4 (additive, plan-phase-5.md "Layer 4 — GraphRAG") — the pure
// community-detection algorithm, exported per the same convention as this
// directory's RAPTOR clustering siblings above.
export {
  detectCommunitiesLouvain,
  type DetectedCommunity,
  type WeightedEdge,
} from "./domain/clustering/louvain-community-detection.js";

// DetectCommunities' own indexing-internal port + pure assembly/sensitivity
// logic (additive, plan-phase-5.md "The community-detection batch job
// (indexing-owned)") — declared in their own files, not domain/ports.ts /
// domain/dtos.ts (this stage's collision-avoidance judgment call; see
// domain/community-store.ts's own header comment). `CommunityStore` mirrors
// `RaptorStore`'s barrel-export treatment: an indexing-internal port,
// exported so its Postgres adapter (below) and the composition root can
// reference the same type.
export type { CommunityStore, CommunityWrite, EntityDescriptor } from "./domain/community-store.js";
export {
  describeEntity,
  memberSummariesForLevel,
  type PersistedCommunityRecord,
} from "./domain/community-assembly.js";
export { communityMaxSensitivity } from "./domain/community-sensitivity.js";

export {
  DEFAULT_CHUNKER_FORMAT_CONFIG,
  DefaultChunker,
  type ChunkerConfigOverrides,
  type ChunkerFormatConfig,
} from "./domain/chunking/default-chunker.js";

// adapters/postgres/ — VectorStore + DocumentStore Postgres implementations
// (this slice). Both take the same (TenantPoolMap, TenantResolver)
// constructor dependencies as llm-usage/'s and identity/'s own Postgres
// adapters (architecture rule 5 — wired at the composition root, never
// self-constructed).
export { PgDocumentStore } from "./adapters/postgres/pg-document-store.js";
// PgCodeContainerReader (additive, docs/plans/plan-codebase-conventions.md Phase 1) — the
// CodeContainerReader port's Postgres implementation, same (pool map, TenantResolver) constructor.
export {
  MAX_BATCH_SOURCE_IDS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  MAX_EXCLUDE_PATTERNS,
  MAX_READ_BYTES,
  MAX_READ_FILES,
  PgCodeContainerReader,
} from "./adapters/postgres/pg-code-container-reader.js";
// PgContainerProfileLookup (docs/plans/plan-codebase-conventions.md Phase 5) - the ContainerProfileLookup port's Postgres implementation.
export { MAX_PROFILE_LOOKUP_REFS, PgContainerProfileLookup } from "./adapters/postgres/pg-container-profile-lookup.js";
export type { PgContainerProfileLookupOptions } from "./adapters/postgres/pg-container-profile-lookup.js";
export { PgVectorStore } from "./adapters/postgres/pg-vector-store.js";
// PgIndexQuery (additive) — the IndexQuery port's Postgres implementation
// (this phase), reusing the same PgPool/TenantPoolMap/tenant-scoped-connection
// pattern as the two adapters above.
export { PgIndexQuery } from "./adapters/postgres/pg-index-query.js";
export type { PgConnection, PgPool, PgPoolClient, TenantPoolMap } from "./adapters/postgres/pg-pool.js";

// PgReconciliationSource / PgConflictAdmin (additive, spec-reconciliation.md,
// decided/implemented) — indexing's third and fourth public ports' Postgres
// implementations, same (pool map, TenantResolver) constructor convention as
// every other Postgres adapter in this package (mirrors PgIndexQuery/
// PgRaptorStore's own barrel-export treatment above/below).
export { PgReconciliationSource } from "./adapters/postgres/pg-reconciliation-source.js";
export { PgConflictAdmin, ConflictAlreadyResolvedError, MalformedConflictCursorError } from "./adapters/postgres/pg-conflict-admin.js";

// PgEnrichmentLayerConfigStore (additive, docs/plans/plan-improve-code-
// indexing.md Phase 2) — the EnrichmentLayerConfigResolver/
// EnrichmentLayerConfigAdmin ports' single shared Postgres implementation,
// same (pool map, TenantResolver) constructor convention as every other
// Postgres adapter in this package.
export { PgEnrichmentLayerConfigStore } from "./adapters/postgres/pg-enrichment-layer-config-store.js";
// Shared-memory costing settings (plan-agent-memory.md P4-4): pure validator + types, and the Pg store behind both ports.
export {
  DEFAULT_MEMORY_COSTING,
  MEMORY_COSTING_FIELDS,
  MODEL_TIERS,
  SPEND_PERIODS,
  MemoryCostingValidationError,
  validateMemoryCostingPatch,
  type MemoryCostingLastRun,
  type MemoryCostingPatch,
  type MemoryCostingSettings,
  type MemoryCostingValidation,
  type ModelTier,
  type SpendPeriod,
} from "./domain/memory-costing.js";
export { PgMemoryCostingStore } from "./adapters/postgres/pg-memory-costing-store.js";

// Per-container indexing policy (additive, docs/plans/plan-container-
// indexing-policy.md Phase 1): pure resolver + its Postgres store implementing
// ContainerIndexingPolicyResolver and ContainerIndexingPolicyAdmin.
export {
  ContainerPolicyLimitError,
  MAX_POLICIES_PER_TENANT,
  applySourceLlmOverride,
  resolveEffectivePolicy,
  sourcePolicyDefault,
  type EffectiveIndexingPolicy,
  type PolicyLayer,
  type PolicyLayerName,
} from "./domain/container-indexing-policy.js";
export type { LlmSkippedEvent, LlmSkippedLayer } from "./app/ingest-pipeline.js";
export { ProjectAwarePolicyResolver, type ProjectAwarePolicyResolverDeps } from "./app/project-aware-policy-resolver.js";
export { PgContainerIndexingPolicyStore, type StampErrorContext } from "./adapters/postgres/pg-container-indexing-policy-store.js";

// PgRaptorStore (additive, Layer 3) — the RaptorStore port's Postgres
// implementation, same (pool map, TenantResolver) constructor convention as
// every other Postgres adapter in this package.
export { PgRaptorStore } from "./adapters/postgres/pg-raptor-store.js";

// PgCodeResolutionCursorStore (additive, docs/plans/plan-code-ast-
// analysis.md Phase 4) — the CodeResolutionCursorStore port's Postgres
// implementation, same (pool map, TenantResolver) constructor convention as
// every other Postgres adapter in this package.
export { PgCodeResolutionCursorStore } from "./adapters/postgres/pg-code-resolution-cursor-store.js";

// CodeAnalysisWorkerRunner (additive, Phase 4) — the CodeAnalysisWorkerRunner
// port's Node worker_threads implementation. Pairs with the WORKER-SIDE
// entry script (adapters/code-analysis/code-analysis-worker-thread.ts),
// which is never imported directly — only spawned by path (see that file's
// own header, and this adapter's own "DEPLOYMENT NOTE").
export {
  CodeAnalysisWorkerRunner as CodeAnalysisWorkerThreadRunner,
  CodeAnalysisWorkerScriptNotFoundError,
  type CodeAnalysisWorkerRunnerOptions,
} from "./adapters/code-analysis/code-analysis-worker-runner.js";

// supersession-write.ts (additive, Layer 2/4 shared) — the in-text
// supersession resolve-and-write step, extracted out of `PgDocumentStore`
// (Layer 2's original home) so `AgeGraphStore` (Layer 4) reuses the exact
// same implementation for a relationship's own `supersedesRef` rather than
// reimplementing it (this stage's task brief — "REUSE Layer 2's ... don't
// reimplement it" — applied to this step too, see that file's own header
// comment).
export { resolveAndInsertSupersession } from "./adapters/postgres/supersession-write.js";

// PgCommunityStore (additive, Layer 4) — the CommunityStore port's Postgres
// implementation, same (pool map, TenantResolver) constructor convention as
// every other Postgres adapter in this package.
export { PgCommunityStore } from "./adapters/postgres/pg-community-store.js";

// UmapGmmClusterEngine (additive, Layer 3) — the ClusterEngine port's
// concrete implementation (umap-js + the hand-rolled GMM in domain/
// clustering/), wired at the composition root under RAPTOR's own config
// namespace (see apps/server/src/config/indexing.config.ts).
export {
  UmapGmmClusterEngine,
  type UmapGmmClusterEngineOptions,
} from "./adapters/raptor/umap-gmm-cluster-engine.js";

// RaptorScheduler (additive, Layer 3) — indexing/'s OWN interval-loop driver
// for the RAPTOR batch job (spec-modules.md "Background work": no shared
// scheduler module). Mirrors connectors/runtime's interval-scheduler.ts
// pattern but is a SEPARATE implementation (architecture rule 5).
export {
  nodeIntervalTick,
  RaptorScheduler,
  type RaptorSchedulerOptions,
  type RaptorTreeBuilder,
  type ScheduledTick,
  type ScheduleTick,
} from "./adapters/scheduler/raptor-scheduler.js";

// CommunityDetectionScheduler (additive, Layer 4) — indexing/'s OWN
// interval-loop driver for the community-detection batch job
// (spec-modules.md "Background work": no shared scheduler module). A
// SEPARATE implementation from RaptorScheduler, not a reuse (see that
// file's own header comment for why).
export {
  CommunityDetectionScheduler,
  nodeCommunityDetectionIntervalTick,
  type CommunityDetectionSchedulerOptions,
  type CommunityDetector,
  type ScheduledCommunityDetectionTick,
  type ScheduleCommunityDetectionTick,
} from "./adapters/scheduler/community-detection-scheduler.js";

// ResolutionScheduler (additive, docs/plans/plan-code-ast-analysis.md
// Phase 4) — indexing/'s OWN interval-loop driver for the cross-file-
// resolution batch job (spec-modules.md "Background work": no shared
// scheduler module). A THIRD, genuinely distinct shape from RaptorScheduler/
// CommunityDetectionScheduler above — see that file's own header comment for
// why (per-tenant CONTAINER DISCOVERY plus per-container timeout/isolation,
// not just "run execute(tenantID) per configured tenant").
export {
  nodeResolutionIntervalTick,
  ResolutionScheduler,
  type ContainerDiscovery,
  type CrossFileEdgeResolver,
  type ResolutionSchedulerOptions,
  type ScheduledResolutionTick,
  type ScheduleResolutionTick,
  type TenantCandidateIndexBuilderPort,
} from "./adapters/scheduler/resolution-scheduler.js";

// TenantCandidateIndexBuilder (additive, Decision 16, docs/plans/plan-workstream-d.md Phase 1/2)
// — the concrete adapter implementing `TenantCandidateIndexBuilderPort` above; builds the
// per-tenant, tenant-wide `CrossContainerCandidate[]` index `resolution-scheduler.ts` injects
// into its own tick loop. See that file's own header comment for the full algorithm/design.
export {
  TenantCandidateIndexBuilder,
  type TenantCandidateIndexBuilderOptions,
} from "./adapters/scheduler/tenant-candidate-index-builder.js";

// AgeGraphStore (additive, Layer 4) — the GraphStore port's concrete Apache
// AGE implementation (plan-phase-5.md "The AGE GraphStore adapter"), wired
// at the composition root under the SAME (TenantPoolMap, TenantResolver)
// constructor convention as every other Postgres-backed adapter in this
// package. Everything AGE-specific (cypher, ag_catalog) stays inside
// adapters/age/ (architecture rule 14, "GraphStore containment") — this
// barrel export is the only door in from outside the package.
export {
  AgeGraphStore,
  type AgeMirrorRetryEvent,
  UnresolvableDocumentTenantError,
  UnresolvableEntityReferenceError,
  type UpsertRelationshipRecord,
} from "./adapters/age/age-graph-store.js";
export { InvalidTraversalDepthError } from "./adapters/age/kb-graph-cypher.js";
export { InvalidRelationshipRecordError, parseRelationshipRecord } from "./adapters/age/relationship-record.js";

// adapters/embedding-tokenizer.ts — the Tokenizer adapter (composition-root
// wiring slice), wrapping embedding/'s XenovaTokenCounter via its barrel
// (never a deep import into embedding/adapters/xenova-embedder.ts itself).
export { EmbeddingTokenizer } from "./adapters/embedding-tokenizer.js";

// app/ — the four ingest use cases + the single DocumentIngestService facade
// implementing the frozen DocumentIngest port (this slice).
export { IndexDocument, type IndexDocumentDeps } from "./app/index-document.js";
export { DeleteDocument, type DeleteDocumentDeps } from "./app/delete-document.js";
export { GetIndexingActivity, type GetIndexingActivityDeps } from "./app/get-indexing-activity.js";
export { MalformedDocumentCatalogCursorError, PgDocumentCatalog } from "./adapters/postgres/pg-document-catalog.js";
// PgHitSourceLookup (docs/plans/plan-agent-notes.md Phase 4) - search/'s unverified-source marking read.
export { MAX_HIT_SOURCE_LOOKUP_REFS, PgHitSourceLookup } from "./adapters/postgres/pg-hit-source-lookup.js";
export { MAX_SOURCE_COVERAGE_ROWS, PgSourceCoverageReader } from "./adapters/postgres/pg-source-coverage-reader.js";
export { PgNoteCorpusReader } from "./adapters/postgres/pg-note-corpus-reader.js";
export { PgIndexingActivityReader } from "./adapters/postgres/pg-indexing-activity-reader.js";
export { ListDocumentRefs, type ListDocumentRefsDeps } from "./app/list-document-refs.js";
// GetDocumentSummaries (additive, docs/plans/plan-manage-confluence-
// index.md WP3) — implements the DocumentSummaryReader port above; NOT
// part of DocumentIngest/DocumentIngestService (architecture rule 14 — a
// distinct, report-facing consumer relationship, wired directly at the
// composition root for accounts/app's GetConfluencePageReport).
export { GetDocumentSummaries, type GetDocumentSummariesDeps } from "./app/get-document-summaries.js";
export { ReindexDocument, type ReindexDocumentDeps } from "./app/reindex-document.js";
export { DocumentIngestService, type DocumentIngestServiceDeps } from "./app/document-ingest-service.js";
// BuildRaptorTree (additive, Layer 3) — the RAPTOR batch job use case
// (plan-phase-5.md "Layer 3 — RAPTOR summaries"), NOT part of DocumentIngest
// — a background job wired at the composition root under RaptorScheduler
// above, never called from the per-document ingest path.
export {
  BuildRaptorTree,
  type BuildRaptorTreeDeps,
  type RaptorBuildResult,
} from "./app/build-raptor-tree.js";
// DetectCommunities (additive, Layer 4) — the community-detection batch job
// use case (plan-phase-5.md "The community-detection batch job
// (indexing-owned)"), NOT part of DocumentIngest — a background job wired at
// the composition root under CommunityDetectionScheduler above, never called
// from the per-document ingest path.
export {
  DetectCommunities,
  type CommunityDetectionResult,
  type DetectCommunitiesDeps,
} from "./app/detect-communities.js";
// ResolveCrossFileEdges (additive, docs/plans/plan-code-ast-analysis.md
// Phase 4) — the cross-file import-resolution batch job use case, NOT part
// of DocumentIngest — a background job wired at the composition root under
// ResolutionScheduler above, never called from the per-document ingest path.
export {
  ResolveCrossFileEdges,
  type ResolveCrossFileEdgesDeps,
  type ResolveCrossFileEdgesResult,
} from "./app/resolve-cross-file-edges.js";
// ParseCodeFilesOffLoop (additive, docs/plans/plan-codebase-conventions.md Phase 1) — the
// OffLoopCodeParser port's implementation over CodeAnalysisWorkerRunner.
export { ParseCodeFilesOffLoop, type ParseCodeFilesOffLoopDeps } from "./app/parse-code-files-off-loop.js";
export { TenantUnusableError } from "./app/tenant-usability.js";
export { MissingReindexMetadataError } from "./app/document-mapper.js";

// Read-surface registries (spec-shared-memory.md finding 1): the leak law enumerates these, never a hand list.
export { BELIEF_DOCUMENT_LOOKUP_SURFACE, DOCUMENT_CATALOG_SURFACE, HIT_SOURCE_LOOKUP_SURFACE, INDEX_QUERY_SURFACE, NOTE_CORPUS_READER_SURFACE, type ReadSurfaceClass } from "./domain/read-surfaces.js";
