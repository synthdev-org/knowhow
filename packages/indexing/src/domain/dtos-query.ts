// Split out of dtos.ts (Codacy file-size limit); dtos.ts re-exports everything here, so import paths are unchanged.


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
