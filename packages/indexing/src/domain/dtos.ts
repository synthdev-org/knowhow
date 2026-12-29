// Plain DTOs / value objects for indexing/'s write (ingest) side
// (docs/plans/plan-phase-2.md "Detailed technical requirements"; architecture
// rule 10 — only plain data crosses a port). Owned by indexing/domain per
// architecture rule 3.
//
// `Document`/`Chunk` are indexing/domain value objects mapped from
// `IndexDocumentInput`/`ChunkWrite` at the boundary — the connector SPI's
// `SourceDocument` type never crosses into this domain (architecture rule 10;
// spec-connectors.md owns `SourceDocument`). The actual mapping function lives
// with the `IndexDocument` use case (app/, a later stage) — this phase only
// fixes the shapes both sides agree on.

// `SourceDocument.format` handshake the Chunker selects a strategy from
// (spec-connectors.md "Normalization contract"; spec-indexing.md "Chunking").
// Shared verbatim with connectors/runtime's SPI — not indexing's own type in
// spirit, but declared here since indexing/domain is what dispatches on it.
import type { CodeFileAnalysis } from "@knowhow/code-analysis";

export type DocumentFormat = "markdown" | "plaintext" | "html" | "code" | "thread";

// indexing/domain's mapped view of one ingest input. Deliberately mirrors
// IndexDocumentInput minus `contextDefaults` (which feeds fact-context
// derivation directly, not the document itself) and minus `metadata`'s
// unrelated ingest bookkeeping — kept close to the wire shape so the future
// app-layer mapping function is a near-identity transform.
export type DocumentVisibility = "org" | "private" | "group";

export interface Document {
  tenantId: string;
  source: string;
  sourceID: string;
  sourceUrl: string | null;
  title: string | null;
  content: string;
  format: DocumentFormat;
  assertedAt: string;
  metadata: Record<string, unknown>;
  /** The connector container this document came from (plan-container-indexing-policy.md A5); absent for legacy callers. */
  containerKey?: string;
  /** spec-shared-memory.md R1: absent means org (a note-source write must set it, indexing rejects otherwise). */
  visibility?: DocumentVisibility;
  /** Owning subject (`user:<uuid>`); required when visibility is private. */
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
  /** Share stamp: the sharer (`user:<uuid>`) and ISO time; absent/null = never shared. */
  sharedBy?: string | null;
  sharedAt?: string | null;
  /** ISO 8601 expiry carried to `documents.expires_at`; absent keeps any stored expiry (a reindex must not clear it). */
  expiresAt?: string | null;
}

// One Chunker output unit. Deliberately has no `id`: chunk ids are generated
// app-side, after the real Chunker runs (plan-phase-2.md "Compute-then-persist
// ordering" step 1) — Chunker itself only knows content/position/size.
export interface Chunk {
  content: string;
  chunkIndex: number;
  tokenCount: number;
}

// ---------------------------------------------------------------------------
// DocumentIngest port DTOs (connector-facing; freeze #2, plan-phase-2.md)
// ---------------------------------------------------------------------------

export interface IndexDocumentInput {
  // required, server-injected, never inferred (named-DTO field -> lowercase `d`,
  // per spec-tenancy.md's Port convention already applied in Phase 1)
  tenantId: string;
  source: string; // from ConnectorDescriptor.source
  sourceID: string; // SourceDocument.sourceId - the upsert key
  sourceUrl: string | null;
  title: string | null;
  content: string; // normalized text
  format: DocumentFormat; // drives chunking strategy selection
  assertedAt: string; // ISO; source timestamp, NEVER ingestion time
  metadata: Record<string, unknown>;
  contextDefaults: ContextDefaults; // resolved by the runtime from per-container config
  /** Optional, additive (plan-container-indexing-policy.md A5): the connector container key, matched exactly against container indexing policy. */
  containerKey?: string;
  /** spec-shared-memory.md R1: absent means org (a note-source write must set it, indexing rejects otherwise). */
  visibility?: DocumentVisibility;
  /** Owning subject (`user:<uuid>`); required when visibility is private. */
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
  /** Share stamp: the sharer (`user:<uuid>`) and ISO time; absent/null = never shared. */
  sharedBy?: string | null;
  sharedAt?: string | null;
  /** ISO 8601 expiry carried to `documents.expires_at`; absent keeps any stored expiry (a reindex must not clear it). */
  expiresAt?: string | null;
}

// spec-fact-context.md axes 1/4/6; config-sourced, zero LLM.
export interface ContextDefaults {
  scopes: string[];
  trustTier: 1 | 2 | 3;
  sensitivity: "public" | "internal" | "restricted" | "confidential";
}

// FROZEN shape (plan-seams.md seam I, RESOLVED; pinned normatively in
// spec-indexing.md). Deliberately no "enrichment degraded" field - enrichment
// degradation is recorded in the llm-usage ledger, not here.
export interface IndexDocumentResult {
  documentId: string;
  chunksIndexed: number;
}

export interface DocumentRef {
  sourceID: string;
}

// ---------------------------------------------------------------------------
// DocumentSummaryReader port DTO (docs/specs/spec-manage-confluence-
// index.md Decision 3; docs/plans/plan-manage-confluence-index.md WP3,
// Assumption A4) — a new, separate, exported cross-module read port, NOT a
// widening of DocumentRef/DocumentIngest above (architecture rule 14: a
// distinct consumer relationship). Its one real consumer, accounts/app's
// GetConfluencePageReport, needs only `sourceUrl` per `sourceId`.
// ---------------------------------------------------------------------------

export interface DocumentSourceSummary {
  sourceId: string;
  sourceUrl: string | null;
}

// ---------------------------------------------------------------------------
// DocumentStore port DTOs (indexing-internal relational-persistence port)
// ---------------------------------------------------------------------------

export interface DocumentWrite {
  source: string;
  sourceID: string;
  sourceUrl: string | null;
  title: string | null;
  content: string;
  metadata: Record<string, unknown>; // carries `format` so ReindexDocument can reselect the Chunker strategy
  chunks: ChunkWrite[];
  /** Ingest-dedup stamp (plan-workstream-7.md D4/D17). Persisted in the same upsert; absent writes NULL, which also clears a stale stamp. */
  ingestFingerprint?: string;
  /** Persisted to `documents.container_key`; absent/null writes NULL (plan-container-indexing-policy.md A3). */
  containerKey?: string | null;
  /** Persisted to `documents.llm_enrichment`; absent writes true (today's behaviour). */
  llmEnrichment?: boolean;
  /** When true an existing row keeps its stored stamp (an unresolved-policy ingest/reindex must never downgrade an enriched document); a new row still takes `llmEnrichment`. */
  keepStoredStamp?: boolean;
  /** Persisted to `documents.visibility`; absent writes org. The upsert overwrites it, so a re-push can flip it. */
  visibility?: DocumentVisibility;
  /** Persisted to `documents.owner_subject`; absent writes NULL. */
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
  /** Persisted to `documents.shared_by` / `shared_at`; absent writes NULL. */
  sharedBy?: string | null;
  sharedAt?: string | null;
  /** Persisted to `documents.expires_at` (ISO 8601). Absent keeps the stored value (a reindex must not clear it); a new row then never expires. */
  expiresAt?: string | null;
}

export interface ChunkWrite {
  id: string; // app-generated; reused verbatim as embeddings.source_id & fact_context.subject_id
  content: string; // raw, unmodified original - never the prefixed string
  chunkIndex: number;
  tokenCount: number;
  metadata: Record<string, unknown>; // Layer 1 keys summary/intent/questions when enriched; empty on degrade
  embedding: number[]; // vector(384) of the prefix-fused string (or raw content, on degrade)
  embeddingModel: string; // embedder.model, recorded on the embeddings row
  factContext: FactContextWrite; // exactly one per chunk
  // Layer 2 (additive, indexing-internal — plan-phase-5.md "Layer 2 —
  // Propositions"). Zero or more atomic propositions extracted from this
  // chunk's content; empty when extraction degraded (never blocks ingest).
  propositions: PropositionWrite[];
}

// spec-fact-context.md axes 1/4/6. Widened (additive, indexing-internal —
// not a cross-module DTO, see architecture rule 10's carve-out for
// indexing-internal shapes) beyond Phase 2's chunk-only literal subset
// (`scopeSource: "inherited"`, `epistemicStatus: "stated"`) so the SAME shape
// also carries a Layer 2 proposition's fact-context row — Phase 2's
// `deriveFactContext` still only ever produces the narrow "inherited"/"stated"
// values it always has; this widening does not change its behavior.
export interface FactContextWrite {
  scopes: string[];
  scopeSource: "inherited" | "explicit";
  assertedAt: string; // ISO already validated -> TIMESTAMPTZ at the boundary
  effectiveFrom?: string; // ISO; undefined on every chunk-level row (no enrichment populates it before Layer 2)
  effectiveUntil?: string;
  // Decision D1 (2026-08-09): undefined on every chunk-level row —
  // LLM-extraction-only, same treatment as effectiveFrom/effectiveUntil
  // (spec-fact-context.md axis 2). Requires effectiveFrom/effectiveUntil
  // both set (DB CHECK enforces this at write time; the adapter never
  // second-guesses the CHECK's own invariant).
  recurrence?: Recurrence;
  // Decision D1's `extra.recurrence_hint` fallback (spec-fact-context.md
  // axis 2, "new required extraction behavior") — a narrow, purpose-built
  // field mapped into the fact_context.extra JSONB column at the adapter
  // boundary (pg-document-store.ts), NOT a generic passthrough blob (the
  // schema's "typed columns for filterable/rankable fields, extra JSONB for
  // deferred-axis hints only" principle). Set only when extraction detected
  // recurring phrasing but could not extract a usable anchor.
  recurrenceHint?: string;
  trustTier: 1 | 2 | 3;
  sensitivity: "public" | "internal" | "restricted" | "confidential";
  epistemicStatus: "stated" | "decided" | "proposed" | "opinion" | "question";
  environment?: string;
  region?: string;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11) — NOT-optional/defaulted (unlike
  // effectiveFrom/effectiveUntil/recurrence/environment/region above): the
  // `fact_context.components` column itself defaults to '{}' rather than
  // allowing NULL, so every FactContextWrite (chunk-fallback or
  // extraction-populated) always carries a real (possibly empty) array —
  // `deriveFactContext` (chunk fallback) sets `[]`; `derivePropositionFactContext`
  // (Layer 2/4 cascade) overlays the extraction's own value or falls through
  // to the chunk's own `[]`.
  components: string[];
}

// Layer 2 (propositions) write-side DTO — additive, indexing-internal
// (plan-phase-5.md "Layer 2 — Propositions"; spec-indexing.md "propositions"
// table). One per `ExtractedProposition` the Enricher returned for a chunk.
export interface PropositionWrite {
  id: string; // app-generated; reused verbatim as embeddings.source_id & fact_context.subject_id
  content: string; // atomic, coreference-resolved statement — from ExtractedProposition.content
  embedding: number[]; // vector(384) of the proposition's own content (no Layer 1 prefix — propositions have none)
  embeddingModel: string; // embedder.model, recorded on the embeddings row
  factContext: FactContextWrite; // initialized from the chunk's row, then the ExtractedContext overlay applied
  // Raw, UNRESOLVED in-text supersession reference text
  // (ExtractedContext.supersedesRef) — resolved to an existing fact_context
  // id in a separate lookup step at write time (spec-indexing.md "Population
  // at enrichment (Layers 2/4)"); absent when the extraction emitted none.
  supersedesRef?: string;
}

export interface StoredDocument {
  content: string;
  title: string | null;
  sourceUrl: string | null;
  metadata: Record<string, unknown>;
  /** `documents.container_key`; null for documents indexed before stamping existed (A4). */
  containerKey?: string | null;
  /** `documents.llm_enrichment` (the stored policy stamp). */
  llmEnrichment?: boolean;
  /** `documents.visibility` / `owner_subject`, so ReindexDocument preserves them. */
  visibility?: DocumentVisibility;
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
  sharedBy?: string | null;
  sharedAt?: string | null;
}

// Backing `DocumentStore.listCodeContainerFiles` (docs/plans/plan-code-ast-
// analysis.md Phase 4, "DocumentStore-widening prerequisite" — the read
// `resolve-cross-file-edges.ts`'s `CrossFileResolver` orchestration needs:
// every current `source='code'` file in one `(repo, branch)` container,
// tenant-scoped). `content`/`contextDefaults`/`assertedAt` are carried here
// (not just `path`/`language`) so a resolver can read a config file's own
// content (e.g. tsconfig.json) and so the calling file's own
// `contextDefaults`/`assertedAt` are available to `deriveFactContext` for a
// resolved cross-file edge's `factContext`, without a second document fetch.
export interface CodeContainerFile {
  sourceID: string;
  documentId: string;
  path: string;
  language: string;
  content: string;
  updatedAt: string;
  contextDefaults: ContextDefaults;
  assertedAt: string;
}

// Backing `DocumentStore.listCodeContainers` (docs/plans/plan-code-ast-
// analysis.md Phase 4, "Own scheduling loop at the composition root" —
// tenant-scoped CONTAINER DISCOVERY, distinct from `CodeContainerFile` above,
// which reads one already-known container's files).
/** One search hit's ref, as `CandidateHit.ref` carries it. */
export interface ContainerProfileHitRef {
  type: EmbeddableSourceType;
  id: string;
}

export interface ContainerProfileLookupRequest {
  tenantId: string;
  /** The caller's access level: a profile above it is never reported (the same rank check retrieval uses). */
  accessLevel: Sensitivity;
  /** One result page's refs (at most MAX_PROFILE_LOOKUP_REFS are examined). */
  refs: readonly ContainerProfileHitRef[];
}

/** A hit's container profile: `profileDocumentId` is `documents.id`, which survives the profile's upserts. */
export interface ContainerProfilePointer {
  ref: ContainerProfileHitRef;
  profileDocumentId: string;
}

export interface CodeContainerRef {
  repo: string;
  branch: string;
}

// ---------------------------------------------------------------------------
// CodeContainerReader / OffLoopCodeParser DTOs (docs/plans/plan-codebase-
// conventions.md Phase 1, step A) — plain data only (architecture rule 10).
// ---------------------------------------------------------------------------

/** Identifies one container plus the paths the reader must never return (R18). */
export interface CodeContainerScope {
  tenantId: string;
  repo: string;
  branch: string;
  /** POSIX regular expressions (Postgres `~`), matched against the file path; a matching file is
   * excluded in SQL, from every read and count except the sensitivity aggregate (which stays
   * conservative and covers the whole container). Populated by the composition root from the
   * connector's include/exclude config; at most 100 patterns of at most 512 characters. */
  excludePathRegexes: readonly string[];
}

export interface CodeContainerFileMetadata {
  sourceID: string;
  path: string;
  language: string;
  sizeBytes: number;
  /** `documents.ingest_fingerprint`, or the content's sha256 hex when the row has none. */
  contentHash: string;
}

export interface CodeContainerMetadata {
  /** Included (not excluded) files, ordered by path then sourceID, at most the requested cap. */
  files: CodeContainerFileMetadata[];
  /** Included files in the container, before the cap. */
  includedFileCount: number;
  /** True when `includedFileCount` exceeds `files.length` (the file cap cut the list). */
  truncated: boolean;
  /** Most restrictive sensitivity over ALL the container's documents (excluded ones too), the
   * union of their scopes (capped) and their least-trusted tier; `null` only when the container
   * has no documents. */
  contextDefaults: ContextDefaults | null;
}

export interface CodeContainerFileContent {
  sourceID: string;
  content: string;
}

export interface CodeContainerContentBatch {
  files: CodeContainerFileContent[];
  /** Requested ids not returned: absent, excluded, larger than the byte cap, or cut by it. */
  omittedSourceIDs: string[];
}

export interface OffLoopParsedFile {
  sourceID: string;
  analysis: CodeFileAnalysis;
}

export interface OffLoopParseFailure {
  sourceID: string;
  /** `crashed`: no result at all (the worker died on it, or it timed out). `unparsed`: the parser ran and reported failure. */
  reason: "crashed" | "unparsed";
}

export interface OffLoopParseResult {
  /** Ordered by sourceID so the result never depends on input order. */
  parsed: OffLoopParsedFile[];
  failed: OffLoopParseFailure[];
}

// Backing `DocumentStore.getCodeLanguageDistribution` (docs/plans/plan-
// extend-graph.md Phase 6, "Build minimal queryable per-tenant, per-language
// code-corpus telemetry") — a `GROUP BY metadata->>'language'` aggregate over
// `source='code'` documents, tenant-scoped, same narrow-read discipline as
// `listDocumentRefs`/`getSummariesByIds`/`listCodeContainerFiles` above.
export interface CodeLanguageDistributionEntry {
  language: string;
  documentCount: number;
}

// ---------------------------------------------------------------------------
// RAPTOR (Layer 3) DTOs — indexing-internal (plan-phase-5.md "Layer 3 —
// RAPTOR summaries"). BuildRaptorTree's own read/write shapes; no
// cross-module contract crosses these (architecture rule 10's
// indexing-internal carve-out, same convention as ChunkWrite/PropositionWrite
// above).
// ---------------------------------------------------------------------------

/** One member BuildRaptorTree clusters — either a chunk (level 0) or a
 * prior-level summary (level 1+), both loaded through the SAME shape so the
 * recursion step (cluster level-0 summary embeddings into level 1, etc.)
 * needs no special-casing (spec-indexing.md Layer 3 step 6). `chunkIds` is
 * `[id]` for a chunk row (it covers only itself) and the summary's own
 * already-recorded transitive leaf-chunk set for a summary row. */
export interface RaptorMember {
  id: string;
  content: string;
  embedding: number[];
  sensitivity: Sensitivity;
  chunkIds: string[];
}

/** BuildRaptorTree's write-side DTO for one new `summaries` row (+ its own
 * `embeddings` row, written by the same adapter call — spec-indexing.md
 * "summaries" table). `sensitivity` is the max-member-sensitivity the use
 * case computed (domain/raptor-sensitivity.ts) — the adapter records it into
 * `metadata`, not a dedicated column (spec-indexing.md "Retrieval
 * interplay": "in summaries/communities metadata for now — promote to a real
 * column if it proves hot"). */
export interface SummaryWrite {
  level: number;
  content: string;
  /** Optional source-type filter this summary covers (spec-indexing.md's
   * `summaries.source` column) — left `null` at MVP: BuildRaptorTree
   * clusters across the whole corpus regardless of a member's originating
   * connector `source`, so there is no single value to record here yet
   * (a judgment call, see this stage's report). */
  source: string | null;
  chunkIds: string[];
  sensitivity: Sensitivity;
  embedding: number[];
  embeddingModel: string;
}

// ---------------------------------------------------------------------------
// Layer 4 (entities/relationships) write-side DTOs — additive,
// indexing-internal (plan-phase-5.md "Layer 4 — GraphRAG"; this stage's task
// brief "indexing/'s WRITE PATH ONLY"). What `app/ingest-pipeline.ts` builds
// from `Enricher.extractEntities`'s per-chunk output and passes into
// `GraphStore.upsertEntities`'s `entities: { entities, relationships:
// unknown[] }` parameter.
//
// JUDGMENT CALL: this is declared here, independently, rather than imported
// from `adapters/age/relationship-record.ts`'s `UpsertRelationshipRecord` —
// `indexing/app` must not depend on a concrete adapter's types (architecture
// rules 2/3; `GraphStore`'s domain-owned port deliberately types
// `relationships` as `unknown[]` precisely because no adapter-agnostic shape
// is fixed at the port, see age-graph-store.ts's own header comment). This
// type is structurally compatible with `UpsertRelationshipRecord` (both are
// independently derived from the same spec-indexing.md "Layer 4"/
// `EntityExtraction` shape) so a value built to this shape satisfies
// `AgeGraphStore`'s runtime validation (`parseRelationshipRecord`) without
// either file importing the other.
// ---------------------------------------------------------------------------

export interface EntityExtractionEntityWrite {
  type: string; // 'person' | 'service' | 'symbol' | 'concept' | 'file' (entities.type)
  name: string;
  // Added (docs/plans/plan-code-ast-analysis.md Phase 3, "Entity sensitivity
  // enforcement") — optional, strictly additive. The static AST-extraction
  // path (app/ingest-pipeline.ts's buildEntityExtractionWrite) sets
  // `{ sourceSensitivity: contextDefaults.sensitivity }` on every
  // DeclaredSymbol/anchoring `type: 'file'` entity it builds, the same
  // sensitivity value already used to derive the document's chunk-level
  // `factContext.sensitivity`. Folded into `entities.metadata`'s existing
  // JSONB merge by AgeGraphStore.upsertEntityRow (age-graph-store.ts) —
  // never overwrites the row's other metadata keys. Consumed on the read
  // side by pg-index-query.ts's `resolveEntity` sensitivity filter, closing
  // a direct-entity-ref sensitivity-bypass gap (see this plan's Security
  // review). Absent for every non-AST entity write — that is the
  // backward-compatible default, not a special case.
  metadata?: Record<string, unknown>;
}

export interface EntityExtractionRelationshipWrite {
  fromEntity: EntityExtractionEntityWrite;
  toEntity: EntityExtractionEntityWrite;
  rel: string;
  // Initialized from the relationship's OWN CHUNK's fact_context row, then
  // the extraction's ExtractedContext overlaid — SAME rule as
  // PropositionWrite.factContext above (derivePropositionFactContext is
  // reused verbatim; see app/ingest-pipeline.ts's buildEntityExtractionWrite).
  factContext: FactContextWrite;
  // Raw, UNRESOLVED in-text supersession reference text — same
  // separate-lookup-step convention as PropositionWrite.supersedesRef above;
  // resolved to an existing fact_context id and written to
  // fact_supersessions (detected_by='in_text') by the adapter that has the
  // relationship's own freshly-generated fact_context id in hand
  // (adapters/age/age-graph-store.ts), since GraphStore.upsertEntities's
  // frozen signature returns void — see that file's doc comment.
  supersedesRef?: string;
}

// One `GraphStore.upsertEntities` call's worth of input — aggregated across
// EVERY chunk of one document (entities deduped by (type, name); a
// relationship's `factContext` already carries its own originating chunk's
// derived context, so relationships need no further per-chunk grouping at
// this shape).
export interface EntityExtractionWrite {
  entities: EntityExtractionEntityWrite[];
  relationships: EntityExtractionRelationshipWrite[];
}

// ---------------------------------------------------------------------------
// GraphStore port DTOs — declared, unimplemented, unreferenced this phase
// (Phase 5). JUDGMENT CALL: declared with spec-indexing.md's full shape
// (rather than the empty placeholder sketched in this phase's brief) since the
// spec already fixes it normatively and declaring the real shape now costs
// nothing and mirrors the "declare-all-at-freeze" pattern the Enricher port
// already established in Phase 1 (plan-seams.md seam C). See ports.ts for the
// interface itself.
// ---------------------------------------------------------------------------

export interface CommunityAssignment {
  communityId: string;
  level: number;
  entityIds: string[];
}

export interface GraphNode {
  entityId: string;
  type: string;
  name: string;
  rel: string;
  depth: number;
}

// ---------------------------------------------------------------------------
// IndexQuery port DTOs (search/-facing read port; freeze #4,
// docs/plans/plan-phase-4.md "IndexQuery — indexing's read port"; shape fixed
// by spec-search.md "IndexQuery — indexing's read port, concrete contract").
// Plain DTOs only (architecture rule 10); every request object carries
// `tenantId` explicitly (named-DTO field -> lowercase `d`, spec-tenancy.md's
// convention, same as IndexDocumentInput above). Refs cross as {type, id}
// pairs — the `chunk:<uuid>` prefixed-string rendering is mcp-server/'s
// presentation concern, never indexing's.
// ---------------------------------------------------------------------------

export type Sensitivity = "public" | "internal" | "restricted" | "confidential";
export type EpistemicStatus = "stated" | "decided" | "proposed" | "opinion" | "question";
export type EmbeddableSourceType = "chunk" | "proposition" | "summary" | "community";
// Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md; spec-
// fact-context.md axis 2, revised): v1 supports only 'annual' (Assumption
// A1 — a CHECK-constrained TEXT so widening later is a one-line migration,
// not a redesign).
export type Recurrence = "annual";

// Read-side rendering of a fact_context row — distinct from FactContextWrite
// above (ingest's write shape). Every field a ranking signal needs
// (spec-search.md's scoring-split boundary): indexing RETURNS these fields
// on every candidate/detail, never folds them into its own score.
export interface FactContext {
  scopes: string[];
  assertedAt: string;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  // Decision D1 (2026-08-09): null = non-recurring (plain fixed window,
  // pre-D1 semantics). When set, effectiveFrom/effectiveUntil are the
  // ANCHOR window (both non-null by the DB's own CHECK) — see
  // index-query-filters.ts's isWithinRecurringWindow.
  recurrence: Recurrence | null;
  epistemicStatus: EpistemicStatus;
  trustTier: 1 | 2 | 3;
  sensitivity: Sensitivity;
  environment: string | null;
  region: string | null;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11) — NOT-optional, matching the column's own
  // NOT NULL DEFAULT '{}' (never null on the read side, unlike
  // effectiveFrom/effectiveUntil/environment/region above). Ranking-only —
  // never a hard filter (search/domain's RankingPolicy is the only consumer
  // that scores it; no SQL predicate in this package ever touches it).
  components: string[];
}

// spec-search.md decision 6 / spec-reconciliation.md decision 6: an
// unresolved-conflict annotation, not a ranking signal — null when no
// unresolved flag exists (the common case), populated from the new
// fact_conflicts table, joined by indexing/'s adapter. The type is added
// here now; the adapter join that actually populates it is a later stage's
// work.
export interface ConflictFlag {
  conflictsWith: { type: "proposition" | "chunk"; id: string };
  detectedAt: string;
}

export interface CandidateHit {
  ref: { type: EmbeddableSourceType; id: string };
  content: string;
  baseScore: number;
  factContext: FactContext | null;
  summary: string | null;
  matchedExcerpt: string | null;
  conflictFlag: ConflictFlag | null;
  /**
   * Plain data (plan-container-indexing-policy.md Phase 5): the persisted
   * container-policy stamp (`documents.llm_enrichment`) of the document this
   * artifact derives from. A derived artifact (proposition, RAPTOR summary)
   * carries the MOST RESTRICTIVE stamp of its source documents; one whose
   * sources cannot be resolved is `false`. `false` = the content must never be
   * sent to an LLM at query time. ABSENT = unknown: consumers MUST treat it as
   * `false` (fail closed).
   */
  llmEnrichment?: boolean;
}

export interface SearchCandidatesRequest {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  vector: number[];
  queryText: string; // for the lexical arm, if indexing fuses one (opaque — see pg-index-query.ts)
  sourceTypes: EmbeddableSourceType[];
  accessLevel: Sensitivity;
  asOf: string; // ISO; default "now" resolved by the caller (search/), never here
  includeSuperseded: boolean;
  includeExpired: boolean;
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A8.1) — the internal-only, past-only temporal widening
  // search/'s query-context inference resolves. Optional (defaults to
  // `false` in the adapter) so every existing caller that constructs this
  // request without it keeps today's exact behavior. NEVER caller-facing on
  // any wire shape — `search/app` is this field's only real producer, via
  // its inference merge (never a raw pass-through of caller input).
  includePastExpired?: boolean;
  /**
   * plan-rag-gaps-2026-12.md Phase 2 (INV-S5/S11): opt-in strict scope mode. When `scopeMode` is `'strict'`, `scopes` is
   * the caller's tag set and an implementation MUST exclude every hit whose `scopeMatch` would be `other` BEFORE the
   * `limit` is applied, or REJECT the request (throw); it must never ignore the mode. Absent = today's behaviour exactly.
   * A hit qualifies iff untagged, tagged `global`, tagged with a caller-held `project:`/`group:` tag, or (when it carries any
   * `note:` tag) tagged with a caller-held non-reserved `note:` tag. See `qualifiesForStrictScope`.
   */
  scopes?: string[];
  scopeMode?: "strict";
  /**
   * INTERNAL, never from any wire shape (plan-memory-reflect.md, review 2026-12-29): a document-source allowlist applied in the
   * candidate SQL BEFORE the limit (`d.source = ANY`), so a reflect over memory sources is not crowded out by KB rows. Absent =
   * no restriction; `[]` matches nothing (fails closed). Summaries (no source, no viewer predicate) are excluded when it is set.
   * An additional narrowing only: the sensitivity and viewer predicates still apply.
   */
  sources?: readonly string[];
  limit: number; // the overfetched candidate budget
}

export type DetailRefType = "document" | "chunk" | "proposition";

export interface GetDetailRequest {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  ref: { type: DetailRefType; id: string };
  accessLevel: Sensitivity;
  asOf: string;
  includeSuperseded: boolean;
  includeExpired: boolean;
}

export interface DocumentDetail {
  ref: { type: "document"; id: string };
  title: string | null;
  source: string;
  sourceURL: string | null;
  content: string;
  updatedAt: string;
  conflictFlag: ConflictFlag | null;
  /** Same contract as `CandidateHit.llmEnrichment`. */
  llmEnrichment?: boolean;
}

export interface ChunkDetail {
  ref: { type: "chunk"; id: string };
  documentRef: { type: "document"; id: string };
  content: string;
  factContext: FactContext | null;
  summary: string | null; // Layer 1's summary — same field as CandidateHit.summary
  conflictFlag: ConflictFlag | null;
  /** Same contract as `CandidateHit.llmEnrichment`. */
  llmEnrichment?: boolean;
}

export interface PropositionDetail {
  ref: { type: "proposition"; id: string };
  chunkRef: { type: "chunk"; id: string };
  documentRef: { type: "document"; id: string };
  content: string;
  factContext: FactContext | null;
  conflictFlag: ConflictFlag | null;
  /** Same contract as `CandidateHit.llmEnrichment`. */
  llmEnrichment?: boolean;
}

// Aggregate fetch (docs/plans/plan-workstream-4.md A1) — a new narrow
// request/DTO pair beside `getDetail`'s, NOT a widening of its union.
export interface GetAggregateDetailRequest {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  ref: { type: "summary"; id: string };
  accessLevel: Sensitivity;
}

export interface SummaryDetail {
  ref: { type: "summary"; id: string };
  level: number;
  content: string;
  // Visible member chunks only (A8): hard-filtered against the caller's
  // access level and capped; never a count of what was hidden.
  memberRefs: Array<{ type: "chunk"; id: string }>;
  /** Same contract as `CandidateHit.llmEnrichment`. */
  llmEnrichment?: boolean;
}

export interface ResolveEntityRequest {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  selector: { id: string } | { name: string; type?: string };
  // Added (docs/plans/plan-code-ast-analysis.md Phase 3, "Entity sensitivity
  // enforcement") — reuses the SAME accessLevel-shaped value every other
  // read on IndexQuery's Postgres adapter already threads through
  // `passesHardFilters`. PgIndexQuery.resolveEntity filters its result in
  // JS against `ResolvedEntity.metadata.sourceSensitivity` using this value
  // (isSensitivityWithinAccess, index-query-filters.ts) — closing a direct
  // entity-ref lookup's sensitivity bypass that this port's SQL-only
  // tenant/id filtering never covered.
  accessLevel: Sensitivity;
}

export interface ResolvedEntity {
  id: string;
  name: string;
  type: string;
  // Added (docs/plans/plan-code-ast-analysis.md Phase 3) — NOT optional,
  // matching `entities.metadata`'s own `NOT NULL DEFAULT '{}'` column
  // (0008_create_entities.sql), so this is always a real (possibly empty)
  // object, never `undefined`. `metadata.sourceSensitivity`, when present,
  // is what `resolveEntity`'s sensitivity filter reads; every entity written
  // before this phase (or from a non-AST source) simply has no
  // `sourceSensitivity` key and is never filtered — backward-compatible by
  // construction.
  metadata: Record<string, unknown>;
}

export interface NeighborsRequest {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  entityID: string;
  depth: number;
  relFilter?: string[];
  accessLevel: Sensitivity;
  asOf: string;
  includeSuperseded: boolean;
  includeExpired: boolean;
}

export interface RelatedEdge {
  entity: { id: string; name: string; type: string };
  rel: string;
  weight: number;
  pathDepth: number;
  factContext: FactContext | null; // from the links row's fact_context, when present
}

export interface RelatedEntitiesForRequest {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  refs: Array<{ type: "chunk" | "proposition"; id: string }>;
  accessLevel: Sensitivity;
}

// Keyed by the input ref's id (spec-search.md's return shape).
export type RelatedEntitiesForResult = Record<
  string,
  Array<{ entity: { id: string; name: string; type: string }; rel: string }>
>;

// ---------------------------------------------------------------------------
// Inventory arm DTOs — declared in the freeze-#4 IndexQuery interface (seam
// M: the whole port freezes now, including these; Phase 6 IMPLEMENTS them,
// it does not add methods). ListReq mirrors spec-search.md's shape exactly;
// asOf/updatedSince are current-state filters, never "as-of-rerun-N".
// ---------------------------------------------------------------------------

export interface ListReq {
  tenantId: string;
  /**
   * spec-shared-memory.md R5/R8: the server-injected viewer (`user:<uuid>`), REQUIRED (never optional) so a caller cannot forget it.
   * `null` = no resolvable viewer: only `org` rows are readable. A row is readable iff `visibility = 'org' OR owner_subject = viewer`.
   */
  viewer: string | null;
  /** plan-memory-groups.md D1: the viewer's live group ids (bound `uuid[]`), REQUIRED so a caller cannot forget it. `[]` = no groups; ignored when `viewer` is null. */
  viewerGroups: readonly string[];
  accessLevel: Sensitivity;
  asOf: string;
  updatedSince?: string;
  limit: number;
  cursor?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface DocumentSummary {
  id: string;
  title: string | null;
  source: string;
  updatedAt: string;
}

export interface EntitySummary {
  id: string;
  name: string;
  type: string;
}

export interface SummaryArtifactSummary {
  id: string;
  level: number;
  content: string;
  chunkIDs: string[];
}

export interface CommunitySummary {
  id: string;
  level: number;
  title: string | null;
  content: string;
  entityIDs: string[];
}

export interface LinkSummary {
  id: string;
  fromRef: { type: string; id: string };
  toRef: { type: string; id: string };
  rel: string;
  weight: number;
  factContext: FactContext | null;
}

// ---------------------------------------------------------------------------
// ReconciliationSource / ConflictAdmin DTOs (spec-reconciliation.md, decided/
// implemented; spec-indexing.md's Ports section, verbatim). Plain DTOs only
// (architecture rule 10) — every ref crosses as a {type, id} pair, same
// convention as IndexQuery's DTOs above.
// ---------------------------------------------------------------------------

// A fact's full content + context, for ConflictJudge's LLM judgment call
// (enrichment/'s fourth arm, consumed only by reconciliation/app).
export interface FactWithContent {
  id: string;
  content: string;
  context: FactContext;
}

export type ConflictDisposition = "supersede" | "split_scope" | "unresolved";
export type ConflictStatus = "active" | "dismissed" | "reverted";

// A row of the fact_conflicts audit log, rendered for ConflictAdmin.listConflicts —
// every disposition, not only unresolved ones, so an admin can see and
// potentially revert automated resolutions too (spec-reconciliation.md decision 7).
export interface ConflictSummary {
  id: string;
  factA: { ref: { type: string; id: string }; excerpt: string };
  factB: { ref: { type: string; id: string }; excerpt: string };
  disposition: ConflictDisposition;
  reasoning: string;
  detectedAt: string;
  status: ConflictStatus;
  resolvedAt: string | null;
}

// ---------------------------------------------------------------------------
// Ingest dedup (docs/plans/plan-workstream-7.md Phase 3). Indexing-internal.
// ---------------------------------------------------------------------------

/** What the delivery looks like, built from the post-`mapInputToDocument` document (A4). */
export interface DedupIncoming {
  contentSha256: string;
  title: string | null;
  sourceUrl: string | null;
  metadata: Record<string, unknown>;
  /** Effective visibility/owner of the delivery; the stored row must equal them to be skipped. */
  visibility?: DocumentVisibility;
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
}

/** Plain-data lookup result (rule 10); `rowMatches` is computed inside Postgres (D11). */
export interface DedupState {
  documentId: string;
  ingestFingerprint: string | null;
  rowMatches: boolean;
  chunkCount: number;
}

export interface FingerprintInputs {
  contentSha256: string;
  format: string;
  contextDefaults: ContextDefaults;
  assertedAt: string;
  embedderModel: string;
  /** Whole resolved `EnrichmentLayerDefaults` (flat object of primitives); hashed entirely so a later field flows in. */
  layerConfig: object;
  chunkerId: string;
  salt: string;
  /** The policy-matching container; a different/added key can change the effective policy, so it must invalidate a stamp. */
  containerKey?: string;
  /** Hashed only when private (old stamps stay valid); a flip or an owner change invalidates the stamp. */
  visibility?: DocumentVisibility;
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
  /** Hashed only when set, so a (re-)share is never dedup-skipped. */
  sharedBy?: string | null;
  sharedAt?: string | null;
}

export type DedupWriteReason = "no_state" | "fingerprint_null" | "fingerprint_changed" | "stored_row_mismatch" | "no_chunks";

export type DedupDecision =
  | { kind: "unchanged"; documentId: string; chunkCount: number }
  | { kind: "write"; reason: DedupWriteReason };

export type DedupSourceLabel = "confluence" | "github" | "slack" | "code" | "webhook" | "notion" | "other";

/** `indexing_dedup_total` decision label. */
export type DedupOutcomeDecision =
  | "write_no_state"
  | "write_fingerprint_null"
  | "write_fingerprint_changed"
  | "write_stored_row_mismatch"
  | "write_no_chunks"
  | "shadow_would_skip"
  | "unchanged_skip"
  | "write_touch_missed"
  | "error_open";

export type DedupStampOutcome = "stamped" | "policy_unresolved" | "degraded" | "supersession_pending" | "graph_pending" | "error" | "none";

/** One per delivery, emitted by the composition-root callback (A3). Phase 3 defines the type only. */
export interface DedupOutcome {
  decision: DedupOutcomeDecision;
  stamp: DedupStampOutcome;
  source: DedupSourceLabel;
  errorClass?: "timeout" | "other";
  /** UTF-8 byte length of `document.content` (D12 avoided-work proxy). */
  contentBytes: number;
  /** Wall seconds of `getDedupState` including pool wait (D14); absent when no lookup ran. */
  lookupSeconds?: number;
}
