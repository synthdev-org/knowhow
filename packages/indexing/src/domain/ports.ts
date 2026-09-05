// Port interfaces owned by indexing/domain (architecture rule 3: "ports are
// interfaces owned by the domain, not the adapter"). Quoted from
// docs/plans/plan-phase-2.md's "Ingest use cases", "DocumentStore", and
// "Chunker" sections, adjusted only for TypeScript idiom (module imports,
// doc-comments). No adapters are built this phase — only VectorStore,
// DocumentStore, and Tokenizer get a real adapter, in a later stage.

import type {
  CandidateHit,
  Chunk,
  ChunkDetail,
  CommunityAssignment,
  CommunitySummary,
  ConflictDisposition,
  ConflictStatus,
  ConflictSummary,
  Document,
  DocumentDetail,
  DocumentRef,
  DocumentSourceSummary,
  DocumentSummary,
  DocumentWrite,
  EntitySummary,
  FactWithContent,
  GetDetailRequest,
  GraphNode,
  IndexDocumentInput,
  IndexDocumentResult,
  LinkSummary,
  ListReq,
  NeighborsRequest,
  Page,
  PropositionDetail,
  RaptorMember,
  RelatedEdge,
  RelatedEntitiesForRequest,
  RelatedEntitiesForResult,
  ResolveEntityRequest,
  ResolvedEntity,
  SearchCandidatesRequest,
  Sensitivity,
  StoredDocument,
  SummaryArtifactSummary,
  SummaryWrite,
} from "./dtos.js";
import type { EnrichmentLayerDefaults } from "./enrichment-layer-defaults.js";

// -----------------------------------------------------------------------
// Connector-facing ingest port (freeze #2). One narrow door
// connectors/runtime uses to write/inspect indexing data (architecture rule
// 14) - distinct from the future IndexQuery read port (Phase 4).
// `reindexDocument`'s v1 consumer is ops re-embed/reindex tooling, not the
// runtime (plan-seams.md seam G, RESOLVED).
// -----------------------------------------------------------------------
export interface DocumentIngest {
  indexDocument(input: IndexDocumentInput): Promise<IndexDocumentResult>;
  deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void>;
  listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]>;
  reindexDocument(tenantID: string, source: string, sourceID: string): Promise<IndexDocumentResult>;
}

// -----------------------------------------------------------------------
// DocumentSummaryReader - a new, separate, exported cross-module read port
// (docs/specs/spec-manage-confluence-index.md Decision 3; docs/plans/
// plan-manage-confluence-index.md WP3, Assumption A4) - NOT a widening of
// DocumentIngest above (architecture rule 14: a distinct consumer
// relationship - report-facing, not connector-facing). Its one real
// consumer is accounts/app's GetConfluencePageReport, which needs only
// `sourceUrl` per `sourceId`, bounded to one report page's worth of ids
// (<=50, enforced by the caller, not this port). Implemented by
// GetDocumentSummaries (app/get-document-summaries.ts), which delegates
// internally to DocumentStore.getSummariesByIds below (indexing-internal
// plumbing, never itself exported outside indexing/) - accounts/app only
// ever imports this port / GetDocumentSummaries, never DocumentStore
// directly.
// -----------------------------------------------------------------------
export interface DocumentSummaryReader {
  getSummariesByIds(tenantId: string, source: string, sourceIds: readonly string[]): Promise<DocumentSourceSummary[]>;
}

// -----------------------------------------------------------------------
// DocumentStore - indexing-internal relational-persistence port (not a
// cross-module contract; spec-indexing.md names it an unnamed "relational
// persistence" adapter capability, plan-phase-2.md names it so the ingest use
// cases depend on a port, not the adapter directly - rules 2/3/5). Distinct
// from VectorStore: DocumentStore owns the documents/chunks/fact_context
// relational rows and the single write transaction; VectorStore.upsert runs
// inside that same adapter's transaction to land the embedding rows (rule 9 -
// no cross-module DB transaction; both are indexing's own SQL).
// -----------------------------------------------------------------------
export interface DocumentStore {
  // Single write txn: upsert the documents row on (tenant_id, source,
  // source_id) -> run the ordered re-ingestion cleanup -> insert the
  // freshly-computed chunks, their embeddings (source_type='chunk',
  // source_id=chunk.id), and one fact_context row per chunk
  // (subject_type='chunk', subject_id=chunk.id). Idempotent: redelivery is
  // harmless.
  writeDocument(tenantID: string, doc: DocumentWrite): Promise<IndexDocumentResult>;

  // Real DELETE on the documents row (chunks ON DELETE CASCADE fires); the
  // polymorphic embeddings + fact_context rows are deleted explicitly in the
  // same txn first. No-op on absent.
  deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void>;

  // Narrow read for the sweep-diff backstop; reads documents only (no join,
  // no context fields).
  listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]>;

  // Fetch the already-stored content for ReindexDocument; null when absent
  // (-> DocumentNotFound).
  getStoredDocument(tenantID: string, source: string, sourceID: string): Promise<StoredDocument | null>;

  // Batch read backing DocumentSummaryReader/GetDocumentSummaries above
  // (docs/plans/plan-manage-confluence-index.md WP3, Assumption A4) - no
  // join, no context fields, same "narrow read" discipline as
  // listDocumentRefs above. Returns a row only for a sourceID that
  // currently exists; a sourceID with no matching document is simply
  // absent from the result (never an error) - GetConfluencePageReport
  // relies on exactly this to omit a status row whose document was
  // deleted from indexing/ between its two reads.
  getSummariesByIds(tenantID: string, source: string, sourceIDs: readonly string[]): Promise<DocumentSourceSummary[]>;
}

// -----------------------------------------------------------------------
// VectorStore - owned by indexing/domain. `upsert` is the only method Phase 2
// exercises (one row per chunk embedding, written inside DocumentStore's
// adapter transaction - see note above). `search` is a Phase-4 read-path
// concern; JUDGMENT CALL: declared now with a minimal placeholder signature
// (rather than omitted) so the port doesn't need a later signature-widening
// change, mirroring the "declare-at-freeze, implement later" pattern already
// used for Enricher's four not-yet-implemented methods (plan-seams.md seam
// C) and GraphStore below. Its exact return shape is genuinely Phase 4's to
// fix against spec-search.md's ScoredRef.
// -----------------------------------------------------------------------
export interface VectorStore {
  upsert(
    tenantID: string,
    sourceType: "chunk" | "proposition" | "summary" | "community",
    sourceId: string,
    embedding: number[],
    model: string,
  ): Promise<void>;

  // Placeholder shape only - not implemented, not called this phase.
  search(
    tenantID: string,
    embedding: number[],
    opts: { sourceTypes: Array<"chunk" | "proposition" | "summary" | "community">; limit: number },
  ): Promise<unknown>;
}

// -----------------------------------------------------------------------
// GraphStore - owned by indexing/domain. Declared, unimplemented, and
// unreferenced by any Phase-2 use case (deferred to Phase 5's AGE adapter).
// Declared with spec-indexing.md's full normative shape rather than an empty
// stub - see the JUDGMENT CALL note on CommunityAssignment/GraphNode in
// dtos.ts.
// -----------------------------------------------------------------------
export interface GraphStore {
  upsertEntities(
    entities: { entities: Array<{ type: string; name: string }>; relationships: unknown[] },
    documentId: string,
  ): Promise<void>;
  detectCommunities(): Promise<CommunityAssignment[]>;
  // `accessLevel` — added 2026-09-05 (fixed a real, unflagged authz gap: the
  // depth>1 arm previously returned every reachable node with NO sensitivity
  // check at all, unlike depth-1's `passesHardFilters`
  // — see age-graph-store.ts's `traverse` "SENSITIVITY HARD FILTER" note for
  // the full writeup). Required, not optional, so no caller can silently
  // fall back to "unfiltered".
  //
  // `asOf`/`includeExpired`/`recurringWindowsEnabled` — added (closes the
  // "Temporal/supersession hard-filtering at depth > 1" gap this port's
  // comment used to document as known-and-open): depth>1 previously ignored
  // a relationship's `effectiveFrom`/`effectiveUntil` window entirely, so an
  // expired relationship fact (e.g. a time-boxed access grant or
  // partnership) kept being traversed and returned as current forever, no
  // matter what `asOf`/`includeExpired` the caller passed — unlike depth-1's
  // `passesHardFilters`, which already enforces this via
  // `isWithinTemporalWindow`. (Supersession is NOT part of this fix: a
  // `links` row's `fact_context` can never actually become a
  // `fact_supersessions` target — the in-text resolver's candidate pool is
  // `subject_type = 'proposition'` only, and `PgReconciliationSource` only
  // ever enumerates chunk/proposition facts — so depth-1's own
  // `passesHardFilters` call for `links` already always passes a hard-coded
  // `isSuperseded = false`; there is no real supersession state to mirror at
  // depth>1 either.) All three are optional, defaulting to "no temporal
  // filtering" (the exact pre-fix behavior) when `asOf` is omitted — the
  // one real caller (`pg-index-query.ts`'s `neighbors`) always supplies all
  // three from its own `NeighborsRequest`/`recurringWindowsEnabled`.
  traverse(
    entityID: string,
    depth: number,
    relFilter: string[] | undefined,
    accessLevel: Sensitivity,
    asOf?: string,
    includeExpired?: boolean,
    recurringWindowsEnabled?: boolean,
  ): Promise<GraphNode[]>;
}

// -----------------------------------------------------------------------
// Chunker - owned by indexing/domain. Pure, deterministic, no I/O; its only
// dependency is the injected Tokenizer (itself pure). Per rule-testing rule
// 4, Chunker is a type indexing owns outright - it is exercised directly (not
// faked) in its own tests; other stages fake Tokenizer only.
// -----------------------------------------------------------------------
export interface Chunker {
  chunk(doc: Document): Chunk[];
}

// -----------------------------------------------------------------------
// Tokenizer - owned by indexing/domain, indexing-INTERNAL (not a
// cross-module *contract* - plan-seams.md's register scope is cross-module
// ports/DTOs only, and this interface itself crosses no boundary). Injected
// into Chunker so token budgeting stays pure domain without importing the
// embedding tokenizer library directly (rules 2/4).
//
// UPDATED (composition-root wiring stage - see that stage's report): the
// concrete adapter (adapters/embedding-tokenizer.ts) wraps embedding/'s
// additive `XenovaTokenCounter` export via the `@knowhow/embedding` barrel,
// rather than loading `@xenova/transformers` a second time directly in this
// module. Reason: embedding/adapters/xenova-embedder.ts's own doc comment
// states it is the ONLY place IN THE `embedding/` MODULE allowed to import
// `@xenova/transformers` (per-module, not repo-wide, since
// packages/reranking/src/adapters/xenova-reranker.ts also has its own,
// separate `@xenova/transformers` import site for its own module -
// code-review finding, fixed 2026-08-13: this comment previously repeated
// the stale repo-wide phrasing) - loading the tokenizer directly here would
// add a second import site WITHIN `embedding/`'s own invariant and violate
// it. Routing through embedding/'s barrel is not a NEW cross-module edge:
// `indexing -> embedding` already exists (tools/module-graph.json) for
// `Embedder`; this is a second import via that same already-legal edge.
// This supersedes this comment's earlier text (written before that wiring
// stage resolved the question).
// -----------------------------------------------------------------------
export interface Tokenizer {
  countTokens(text: string): number;
}

// -----------------------------------------------------------------------
// RaptorStore - owned by indexing/domain, indexing-INTERNAL (not a
// cross-module contract - BuildRaptorTree, Layer 3's own use case
// (plan-phase-5.md "Layer 3 — RAPTOR summaries"), is its only consumer).
// Distinct from DocumentStore: DocumentStore owns the per-document ingest
// write transaction; RaptorStore owns the whole-corpus batch read (every
// chunk's embedding, or every summary embedding at a given prior level) and
// the summaries table's own write. This narrower, purpose-built port is the
// concrete shape the plan's "Load all chunk embeddings (via the existing
// VectorStore/DocumentStore)" instruction takes (architecture rule 14 —
// narrow, purpose-built ports, one per real need) rather than widening
// DocumentStore/VectorStore's existing per-document-write-shaped methods to
// also serve a whole-corpus batch read they were never designed for.
// -----------------------------------------------------------------------
export interface RaptorStore {
  // Every chunk in the tenant's corpus, embedding + its fact_context
  // sensitivity, each contributing itself as its own chunkIds=[id] leaf set —
  // BuildRaptorTree's level-0 input.
  loadChunkVectors(tenantID: string): Promise<RaptorMember[]>;

  // Every summary at the given level, embedding + its own already-recorded
  // max-member sensitivity/chunk_ids — BuildRaptorTree's level>0 input (the
  // recursion step clusters level L's summaries into level L+1).
  loadSummaryVectors(tenantID: string, level: number): Promise<RaptorMember[]>;

  // Persists one new summaries row AND its embeddings row (source_type =
  // 'summary'), in one transaction — mirrors DocumentStore.writeDocument's
  // "own row + its embedding row together" convention. Returns the new row's
  // generated id (unused by BuildRaptorTree itself this phase, but returned
  // for symmetry with every other insert in this file, and so a future stage
  // doesn't need a port signature change to start using it).
  saveSummary(tenantID: string, summary: SummaryWrite): Promise<string>;

  // Deletes every summaries row belonging to tenantID, AND their matching
  // embeddings rows (source_type = 'summary') — `embeddings.source_id`
  // carries no FK (it is polymorphic across chunk/proposition/summary/
  // community), so both tables are cleared explicitly, in one transaction.
  // BuildRaptorTree.execute calls this FIRST, before rebuilding, so a
  // repeated run reflects the current corpus exactly — not the current
  // corpus's summaries UNIONED with every prior run's (spec-indexing.md
  // Goals: "re-running a batch layer ... is safe to do repeatedly" means
  // idempotent-converges, not "only ever additive").
  clearSummaries(tenantID: string): Promise<void>;
}

// -----------------------------------------------------------------------
// ClusterEngine - owned by indexing/domain, indexing-INTERNAL. Wraps RAPTOR's
// UMAP-reduce + GMM-soft-clustering steps (spec-indexing.md Layer 3 steps
// 2-3) behind ONE narrow port so BuildRaptorTree's orchestration (assemble
// clusters -> summarize -> embed -> recurse -> stop) is unit-testable against
// a FAKE clusterer (rule-testing: fakes at ports), without exercising the
// real numeric implementation (umap-js + a hand-rolled GMM/EM routine, see
// adapters/raptor/umap-gmm-cluster-engine.ts) in every orchestration test.
// Soft membership is load-bearing (spec-indexing.md: "a chunk can belong to
// more than one cluster") - the returned clusters are allowed to overlap;
// the port's contract does NOT promise a partition.
// -----------------------------------------------------------------------
export interface ClusterEngine {
  // Soft-clusters `vectors` (parallel array; index i = the i-th input
  // vector). Returns one entry per cluster, each an array of member indices
  // into `vectors` - already thresholded by the engine's own configured
  // membership cutoff (spec-indexing.md gives "e.g. 0.1" as an example
  // starting value; the concrete threshold is an adapter-level config
  // concern, not part of this port's contract). A vector may appear in more
  // than one cluster's member list (soft membership). Never throws for "too
  // few points to cluster meaningfully" - degrades to a single trivial
  // cluster (or `[]` for zero input vectors) instead, per spec-indexing.md's
  // Goals invariant that a layer with insufficient data degrades rather
  // than errors.
  cluster(vectors: number[][]): Promise<number[][]>;
}

// -----------------------------------------------------------------------
// IndexQuery — indexing's SECOND public port (freeze #4,
// docs/plans/plan-phase-4.md; architecture rule 14 — "a module should still
// expose several narrow, purpose-built ports, one per real consumer
// relationship... indexing exposes a separate port each to connectors,
// search, and reconciliation"). A distinct, narrow door from `DocumentIngest`
// above — never add a method there for this; `reconciliation/` (post-MVP)
// gets its own separate port later, never methods added here either.
//
// Definition owned by indexing/domain (architecture rule 3, from indexing's
// side of the boundary); shape fixed by spec-search.md ("IndexQuery —
// indexing's read port, concrete contract"), its consumer's spec, per
// spec-modules.md's assignment. Plain DTOs only (rule 10) — every ref
// crosses as a `{type, id}` pair; the `chunk:<uuid>` prefixed-string
// rendering is mcp-server/'s presentation concern, never indexing's.
//
// Hard filters (tenant_id via RLS, sensitivity vs. accessLevel — narrow-only,
// temporal window vs. asOf, supersession) and base relevance (`baseScore` —
// contract is only "monotone, higher = more relevant") are computed INSIDE
// this port's Postgres implementation, and NOWHERE in search/ — the
// scoring-split boundary (plan-phase-4.md "The scoring split boundary").
// Every ranking SIGNAL (scope, trust tier, epistemic status, staleness,
// environment/region) instead lives in search/domain's RankingPolicy —
// this port only ever RETURNS those fields (as `factContext`), never folds
// them into its own score.
//
// The WHOLE interface froze at Phase 4 (seam M, plan-seams.md) — including
// `resolveEntity`/`neighbors`/`relatedEntitiesFor` (real as of Layer 4,
// Phase 5) and the declared `list*` inventory arm below, which froze
// UNIMPLEMENTED and is IMPLEMENTED here at Phase 6, mirroring Enricher's own
// declare-all-at-freeze pattern (plan-seams.md seam C) — no method added,
// freeze #4 intact.
// -----------------------------------------------------------------------
export interface IndexQuery {
  // Stage 3 of search/'s pipeline. Hard filters + base relevance applied
  // inside; returns candidates WITH fact-context fields so search/ can rank.
  searchCandidates(req: SearchCandidatesRequest): Promise<CandidateHit[]>;

  // Backs GetRef. Same hard filters; a row that fails them returns `null`,
  // indistinguishable from absent — the NOT_FOUND conflation is thereby
  // enforced at the data owner, so search/ cannot leak existence even by bug.
  getDetail(req: GetDetailRequest): Promise<DocumentDetail | ChunkDetail | PropositionDetail | null>;

  // GetRelated step 1 — resolution. Wired to typed-empty this phase (no
  // `entities` table yet); never throws.
  resolveEntity(req: ResolveEntityRequest): Promise<ResolvedEntity[]>;

  // GetRelated step 2 — traversal (relational at depth 1, GraphStore.traverse
  // at depth > 1). Wired to typed-empty this phase (no `entities`/`links`/AGE
  // yet); never throws.
  neighbors(req: NeighborsRequest): Promise<RelatedEdge[]>;

  // Stage 5 — one BATCHED call for include_related, never N per-hit calls
  // (rule 12). Wired to typed-empty per input ref this phase; never throws.
  relatedEntitiesFor(req: RelatedEntitiesForRequest): Promise<RelatedEntitiesForResult>;

  // Inventory arm — declared here at freeze #4 (seam M); implemented Phase 6
  // (wiki/'s ReconcileStructure, via search/'s Inventory port, is the sole
  // consumer). Paged, hard-filtered (tenant/sensitivity where applicable/
  // temporal/updatedSince), UNRANKED enumeration — see
  // adapters/postgres/pg-index-query.ts's own doc comment for the concrete
  // per-table filter rules.
  listDocuments(req: ListReq): Promise<Page<DocumentSummary>>;
  listEntities(req: ListReq): Promise<Page<EntitySummary>>;
  listSummaries(req: ListReq): Promise<Page<SummaryArtifactSummary>>;
  listCommunities(req: ListReq): Promise<Page<CommunitySummary>>;
  listLinks(req: ListReq): Promise<Page<LinkSummary>>;
}

// -----------------------------------------------------------------------
// ReconciliationSource — indexing's THIRD public port (spec-reconciliation.md,
// decided/implemented; architecture rule 14 — "a module should still expose
// several narrow, purpose-built ports, one per real consumer relationship...
// indexing exposes a separate port each to connectors, search, and
// reconciliation"). A distinct, narrow door from `DocumentIngest`/`IndexQuery`
// above — never add a method there for this; consumed only by
// `reconciliation/app`, never by `search/` or `accounts/` (which get their
// own ports — `IndexQuery` and `ConflictAdmin` respectively).
//
// Definition owned by indexing/domain (architecture rule 3); shape fixed by
// spec-indexing.md's Ports section (copied verbatim from
// spec-reconciliation.md's Ports section, its source spec).
// -----------------------------------------------------------------------
export interface ReconciliationSource {
  // Seed enumeration for the sweep — a paginated walk of this tenant's
  // fact_context ids, most-recently-asserted first, so a bounded per-run page
  // naturally prioritizes fresher facts. Implementation-necessity addition
  // (not in spec-reconciliation.md's original port sketch, which named only
  // findConflictCandidates/getFactWithContent below as reads) — without an
  // enumeration method the sweep has no way to seed findConflictCandidates at
  // all; added as a third ReconciliationSource read, same "Bound the work"
  // goal as the pre-filter (spec-reconciliation.md decision 2).
  listFactIds(req: {
    tenantId: string;
    limit: number;
    cursor?: string;
  }): Promise<{ items: string[]; nextCursor?: string }>;

  // Candidate generation (spec-reconciliation.md decision 1) — vector-
  // similarity lookup against a fact's own embedding; the adapter handles the
  // embedding comparison internally, reconciliation/ never sees a raw
  // vector. fanIn is entity/link reference count to the same subject
  // (GraphRAG Layer 4).
  findConflictCandidates(req: {
    tenantId: string;
    factId: string;
    limit: number;
  }): Promise<Array<{ factId: string; similarity: number; fanIn: number }>>;

  // Fetch full content + context for the LLM judgment call
  // (enrichment/'s ConflictJudge arm).
  getFactWithContent(req: { tenantId: string; factId: string }): Promise<FactWithContent | null>;

  // Pre-filter signal (spec-reconciliation.md decision 2: "any prior
  // unresolved-conflict flag from an earlier run"). True only when this
  // canonical pair already has an ACTIVE, disposition='unresolved'
  // fact_conflicts row — a dismissed row deliberately does not count
  // (decision 7: "A dismissed row is excluded from the pre-filter's 'prior
  // unresolved-conflict flag' signal"). Implementation-necessity addition
  // (2026-08-06, fixing acceptance criterion 6): the original port sketch
  // had no read backing this signal, so reconciliation/app always passed
  // `false` into `scorePreFilterCandidate` — closing that gap here, rather
  // than folding it into `findConflictCandidates`'s return shape, keeps this
  // as a single targeted read the caller invokes per-candidate, the same
  // granularity every other ReconciliationSource read already operates at.
  hasPriorConflictFlag(req: { tenantId: string; factAId: string; factBId: string }): Promise<boolean>;

  // Disposition: supersede. Reuses the existing fact_supersessions write path
  // (spec-modules.md's dependency graph names it "fact_supersessions write
  // port"), detected_by = 'reconciliation'. Also logs a fact_conflicts row
  // (disposition = 'supersede', status = 'active') in the same transaction,
  // so ConflictAdmin.revertResolution below has a record to act on.
  recordSupersession(req: {
    tenantId: string;
    supersedingId: string;
    supersededId: string;
    reasoning: string;
  }): Promise<void>;

  // Disposition: split_scope (spec-reconciliation.md decision 4). Narrow-only
  // — rejects newScopes not a subset of the fact's current scopes; mirrors
  // spec-fact-context.md axis 6's sensitivity narrow-only enforcement.
  // Snapshots the fact's pre-narrowing scopes into the logging fact_conflicts
  // row (previous_scopes) in the same transaction, for revert.
  //
  // `peerFactId` — implementation-necessity addition (2026-08-06 final
  // verification pass), same category as `listFactIds` above: the frozen
  // single-fact-id signature this port originally shipped with
  // (`{ tenantId, factId, newScopes, reasoning }`) has no second fact id to
  // pair with `factId` when writing the logging `fact_conflicts` row, but
  // that row's schema (migrations/0012) requires a genuine PAIR
  // (`CHECK (fact_a_id < fact_b_id)`, both columns `NOT NULL`) — so an
  // adapter built strictly to the frozen signature can update
  // `fact_context.scopes` but can never actually log the row
  // `ConflictAdmin.revertResolution`'s split_scope branch depends on,
  // permanently breaking Delivery phase 5 / acceptance criterion 11 for
  // every split_scope resolution the sweep ever produces. `reconciliation/
  // app`'s caller always has both facts of the pair in hand (`ConflictJudge`'s
  // `scopeNarrowing` output narrows one fact of a two-fact judgment) so
  // supplying the other one costs the caller nothing. `peerFactId` is that
  // other fact's id — used ONLY to canonically order and log the
  // `fact_conflicts` row (`LEAST(factId, peerFactId)`/`GREATEST(...)`,
  // `previous_scopes` = the snapshot before narrowing); it plays no part in
  // the narrow-only validation itself, which still only ever compares
  // `factId`'s own current/new scopes.
  narrowFactScope(req: {
    tenantId: string;
    factId: string;
    peerFactId: string;
    newScopes: string[];
    reasoning: string;
  }): Promise<void>;

  // Disposition: unresolved (spec-reconciliation.md decision 4/5). Idempotent
  // on (factAId, factBId) — a re-run that rediscovers the same unresolved
  // pair does not create a duplicate active row.
  flagConflict(req: {
    tenantId: string;
    factAId: string;
    factBId: string;
    reasoning: string;
  }): Promise<void>;
}

// -----------------------------------------------------------------------
// ConflictAdmin — indexing's FOURTH public port (spec-reconciliation.md
// decision 7, decided/implemented; architecture rule 14). Consumed only by
// accounts/'s management-plane wrappers — deliberately separate from
// ReconciliationSource above, even though both read/write fact_conflicts,
// because a background job and a human admin action are different consumer
// relationships with different failure semantics (one is an at-least-once
// batch writer; the other is a request/response mutation an admin expects to
// succeed or fail synchronously with a specific error).
//
// Definition owned by indexing/domain (architecture rule 3); shape fixed by
// spec-indexing.md's Ports section (copied verbatim from
// spec-reconciliation.md's Ports section, its source spec).
// -----------------------------------------------------------------------
export interface ConflictAdmin {
  // Returns every disposition by default — an admin needs to see automated
  // resolutions to decide whether to revert them, not only pending
  // unresolved flags; status/disposition filters are optional narrowing, not
  // the default view.
  listConflicts(req: {
    tenantId: string;
    disposition?: ConflictDisposition;
    status?: ConflictStatus;
    limit: number;
    cursor?: string;
  }): Promise<{ items: ConflictSummary[]; nextCursor?: string }>;

  // disposition = 'unresolved', status = 'active' only (spec-reconciliation.md
  // decision 7); rejects otherwise (surfaced to the UI as the "already
  // resolved" 409-shaped error).
  dismissConflict(req: { tenantId: string; conflictId: string; note: string }): Promise<void>;

  // disposition = 'supersede' | 'split_scope', status = 'active' only
  // (spec-reconciliation.md decision 7); rejects otherwise. Deletes the
  // fact_supersessions edge, or restores previous_scopes, per disposition —
  // indexing/'s adapter branches on the stored disposition internally.
  revertResolution(req: { tenantId: string; conflictId: string; note: string }): Promise<void>;
}

// -----------------------------------------------------------------------
// EnrichmentLayerConfigResolver — indexing's FIFTH public port
// (docs/plans/plan-improve-code-indexing.md Phase 2; spec-indexing.md
// Amended, "Indexing layers"). Mirrors ReconciliationSource/ConflictAdmin
// above (architecture rule 14 — "a module should still expose several
// narrow, purpose-built ports, one per real consumer relationship... indexing
// exposes a separate port each to connectors, search, and reconciliation"):
// a background ingest read and a human admin read/write are different
// consumer relationships with different failure semantics, even though both
// read/write the SAME `enrichment_layer_config` table (migrations/0016).
//
// Consumed only by indexing/app's IndexDocument/ReindexDocument (Phase 5) —
// never by accounts/app, which gets its own port (EnrichmentLayerConfigAdmin
// below). A resolver failure degrades to the pure defaultEnrichmentLayerConfig
// fallback at the call site (Phase 5) rather than propagating; this port
// itself just reports what it finds.
// -----------------------------------------------------------------------
export interface EnrichmentLayerConfigResolver {
  resolve(tenantId: string, source: string): Promise<EnrichmentLayerDefaults>;
}

// -----------------------------------------------------------------------
// EnrichmentLayerConfigAdmin — indexing's SIXTH public port
// (docs/plans/plan-improve-code-indexing.md Phase 2; spec-indexing.md
// Amended, "Indexing layers"). Deliberately separate from
// EnrichmentLayerConfigResolver above, even though both read/write
// `enrichment_layer_config`, per architecture rule 14 — the same
// "different consumer relationship, different port" split
// ReconciliationSource/ConflictAdmin already establish for fact_conflicts.
//
// Consumed only by accounts/app's management-plane wrapper (Phase 3) —
// never by indexing/app's ingest use cases, which get their own narrower
// read-only port above.
// -----------------------------------------------------------------------
export interface EnrichmentLayerConfigView extends EnrichmentLayerDefaults {
  source: string;
  layer2IsDefault: boolean; // true when no override row exists for layer2
  layer4IsDefault: boolean;
}

export interface EnrichmentLayerConfigAdmin {
  get(tenantId: string, source: string): Promise<EnrichmentLayerConfigView>;
  set(
    tenantId: string,
    source: string,
    input: { layer2Enabled?: boolean; layer4Enabled?: boolean },
  ): Promise<EnrichmentLayerConfigView>;
}
