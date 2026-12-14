// CommunityStore — owned by indexing/domain, indexing-INTERNAL (not a
// cross-module contract; plan-seams.md's register scope is cross-module
// ports/DTOs only — DetectCommunities, Layer 4's own community-detection
// batch job (plan-phase-5.md "Layer 4 — GraphRAG" / "The community-detection
// batch job (indexing-owned)"), is this port's only consumer). Mirrors
// RaptorStore's role for Layer 3 (domain/ports.ts): a narrow, purpose-built
// port for DetectCommunities' own whole-corpus batch read + write, not a
// widening of DocumentStore/VectorStore's per-document-write-shaped methods
// (architecture rule 14).
//
// DELIBERATELY DECLARED IN ITS OWN FILE rather than added to the existing
// domain/ports.ts / domain/dtos.ts (this stage's own judgment call, recorded
// here and in this stage's report): this Phase-5 Layer-4 slice runs in
// PARALLEL with two sibling agents (the ingest-pipeline/index-document
// write-path, and pg-index-query.ts's read-path), both of whom are also
// plausible editors of those two large, shared files. Keeping this port +
// its DTOs in a new file isolates this stage's edit surface entirely,
// eliminating a collision risk without weakening architecture rule 3
// ("ports are interfaces owned by the domain") — this file still lives under
// `domain/`, matching the directory-shape template's explicit allowance for
// ports to live in "domain/ports/ — interface definitions, if not
// colocated" rather than only ports.ts.
//
// TENANT-ID GAP this port's `resolveEntityTenant` exists to close (see
// adapters/age/age-graph-store.ts's "TENANT-ID GAP IN THE FROZEN SIGNATURE"
// header note, and migrations/0011_create_graph_tenant_resolution.sql's own
// comment): `GraphStore.detectCommunities()` takes no tenantID and returns
// `CommunityAssignment[]` spanning EVERY tenant that owns at least one
// entity, with no `tenantId` field on the DTO itself. `DetectCommunities`
// (app/detect-communities.ts) uses this method to explicitly VERIFY which
// tenant a returned assignment actually belongs to before doing anything
// tenant-scoped with it — never inferred/trusted from the assignment's own
// shape (spec-indexing.md "Architecture position": "tenantID is required and
// threaded, never inferred").

import type { Sensitivity } from "./dtos.js";

/** `{id, type, name}` for one entity — DetectCommunities' level-0
 * member-description input (level 0's `memberSummaries` are the member
 * entities' own descriptive text; see community-assembly.ts). */
export interface EntityDescriptor {
  id: string;
  type: string;
  name: string;
}

/** DetectCommunities' write-side DTO for one new `communities` row (+ its own
 * `embeddings` row, written by the same adapter call — mirrors
 * `RaptorStore.saveSummary`'s "own row + its embedding row together"
 * convention, domain/ports.ts). `sensitivity` is the max-member-sensitivity
 * this use case computed (domain/community-sensitivity.ts) — the adapter
 * records it into `metadata`, not a dedicated column, same convention
 * `SummaryWrite.sensitivity` already established for `summaries.metadata`
 * (spec-indexing.md "Retrieval interplay": "in summaries/communities
 * metadata for now — promote to a real column if it proves hot"). */
export interface CommunityWrite {
  level: number;
  /** Louvain/Leiden-assigned grouping id from `GraphStore.detectCommunities()`
   * (`CommunityAssignment.communityId`) — opaque, regenerated on every
   * re-run (spec-indexing.md "Layer 4"; `communities.community_id`'s own
   * column comment, migrations/0010). */
  communityId: string;
  /** Left `null` at MVP — `Enricher.summarizeCommunity` returns only a
   * summary paragraph, no distinct short title, and neither spec-indexing.md
   * nor plan-phase-5.md's Layer 4 section names a title-generation step.
   * `communities.title` is nullable precisely for this (migrations/0010) —
   * a documented judgment call, not an oversight; see this stage's report. */
  title: string | null;
  content: string; // Enricher.summarizeCommunity's output
  entityIds: string[];
  sensitivity: Sensitivity;
  embedding: number[];
  embeddingModel: string;
}

export interface CommunityStore {
  /**
   * Resolves the tenant that owns `entityId` via the already-migrated
   * `resolve_entity_tenant` SQL function (migrations/0011 — the SAME
   * function `AgeGraphStore` itself uses internally, called here from a
   * separate adapter rather than reaching into that class's private method,
   * per architecture rule 5's "never reach back into another module's — or
   * a sibling adapter's — internals"), or `null` if the entity does not
   * exist (or was deleted between `GraphStore.detectCommunities()` returning
   * it and this lookup running).
   */
  resolveEntityTenant(entityId: string): Promise<string | null>;

  /** Loads `{id, type, name}` for exactly the given entity ids, scoped to
   * `tenantID` (RLS + explicit predicate, same defense-in-depth convention
   * every other adapter in this package uses). */
  loadEntities(tenantID: string, entityIds: readonly string[]): Promise<EntityDescriptor[]>;

  /** The subset of `entityIds` that any policy-flagged document
   * (`documents.llm_enrichment = false`) ever contributed — via
   * `entity_documents` provenance (migrations/0024) or the legacy
   * last-writer `metadata.lastSeenDocumentId` stamp. DetectCommunities
   * removes these ids BEFORE summarisation so a flagged container's entity
   * names never reach `Enricher.summarizeCommunity`
   * (docs/plans/plan-container-indexing-policy.md Phase 3 Task 0 finding). */
  loadPolicyExcludedEntityIds(tenantID: string, entityIds: readonly string[]): Promise<string[]>;

  /** The `sensitivity` of every `fact_context` row (`subject_type = 'link'`)
   * belonging to a `links` row that touches any of `entityIds` at either
   * endpoint (`from_id` or `to_id`, `from_type`/`to_type = 'entity'`) — the
   * raw input to this community's max-member-sensitivity computation
   * (domain/community-sensitivity.ts). Returns `[]` when no link touches any
   * of this community's entities (a singleton community with no
   * relationships) — the caller, not this port, decides the fallback. */
  loadLinkSensitivities(tenantID: string, entityIds: readonly string[]): Promise<Sensitivity[]>;

  /** Persists one new `communities` row AND its `embeddings` row
   * (source_type='community'), in one transaction. Returns the new row's
   * generated id. */
  saveCommunity(tenantID: string, community: CommunityWrite): Promise<string>;

  /** Deletes every `communities` row belonging to `tenantID`, AND their
   * matching `embeddings` rows (source_type='community') — `embeddings
   * .source_id` carries no FK (polymorphic across chunk/proposition/summary/
   * community), so both tables are cleared explicitly, in one transaction.
   * `DetectCommunities.execute` calls this FIRST, before persisting this
   * run's Leiden output, so a repeated run over an unchanged (or changed)
   * graph converges to one consistent set of communities per level instead
   * of accumulating every prior run's rows on top (spec-indexing.md Goals:
   * "re-running a batch layer ... is safe to do repeatedly" means
   * idempotent-converges, not "only ever additive") — mirrors
   * `RaptorStore.clearSummaries`'s identical role for Layer 3. */
  clearCommunities(tenantID: string): Promise<void>;
}
