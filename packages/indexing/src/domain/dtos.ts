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
import type { Recurrence, Sensitivity } from "./dtos-query.js";

export type { CodeContainerContentBatch, CodeContainerFile, CodeContainerFileContent, CodeContainerFileMetadata, CodeContainerMetadata, CodeContainerRef, CodeContainerScope, CodeLanguageDistributionEntry, ContainerProfileHitRef, ContainerProfileLookupRequest, ContainerProfilePointer, OffLoopParseFailure, OffLoopParseResult, OffLoopParsedFile } from "./dtos-code.js";
export type { CandidateHit, ChunkDetail, CommunitySummary, ConflictDisposition, ConflictFlag, ConflictStatus, ConflictSummary, DetailRefType, DocumentDetail, DocumentSummary, EmbeddableSourceType, EntitySummary, EpistemicStatus, FactContext, FactWithContent, GetAggregateDetailRequest, GetDetailRequest, LinkSummary, ListReq, NeighborsRequest, Page, PropositionDetail, Recurrence, RelatedEdge, RelatedEntitiesForRequest, RelatedEntitiesForResult, ResolveEntityRequest, ResolvedEntity, SearchCandidatesRequest, Sensitivity, SummaryArtifactSummary, SummaryDetail } from "./dtos-query.js";
export type { DedupDecision, DedupIncoming, DedupOutcome, DedupOutcomeDecision, DedupSourceLabel, DedupStampOutcome, DedupState, DedupWriteReason, FingerprintInputs } from "./dtos-dedup.js";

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
