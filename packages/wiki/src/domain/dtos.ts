// Plain DTOs / value objects for wiki/domain (architecture rule 10 — only
// plain data crosses a port; rule 3 — ports and their DTOs are owned by the
// domain, not the adapter). docs/plans/plan-phase-6.md "3. WikiContent port
// + its DTOs" / "2. wiki schema"; docs/specs/spec-wiki.md "Data model" /
// "Content DTOs" are the authoritative shapes this file reproduces (this
// file's own comments flag the handful of places this stage had to make an
// explicit judgment call the spec/plan left as "implementation detail").
//
// Two families live in this one file, mirroring how indexing/domain/dtos.ts
// keeps its ingest-port DTOs and its read-port DTOs together:
//   1. WikiContent port DTOs — cross wiki/'s OWN module boundary (consumed by
//      wiki/adapters/http and any future export adapter). `SearchResults`
//      reuses @knowhow/search's `ScoredResult`/`SearchOpts` types directly
//      (plan-phase-6.md: "reused verbatim") — the ONE deliberate cross-module
//      type import in this file, via wiki/'s own frozen `wiki/ -> search/app`
//      edge. Never `@knowhow/indexing` — wiki/ has no edge to indexing/ at
//      all (Key invariant 6; rule 11).
//   2. StructureStore port DTOs — wiki-INTERNAL (this port never crosses
//      wiki/'s own module boundary: wiki/adapters/postgres implements it,
//      wiki/app calls it, both inside this same module). Design a plain,
//      complete surface over the five wiki.* tables (migrations/ in this
//      same stage) for a later, parallel app-layer stage to build against as
//      a fake (rule-testing rule 4) while another parallel stage implements
//      it for real in Postgres.

import type { ScoredResult } from "@knowhow/search";

export type { QueryContext, ScoredResult, SearchOpts } from "@knowhow/search";

// ---------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------

// spec-wiki.md "Data model" — wiki.page.kind's five values. `cluster`'s
// future topic/decision/failure-mode sub-shapes (spec-wiki.md "Page shape
// contract") are explicitly deferred until Layer 4 exists ("an
// implementation detail for whoever builds this, not a design fork to
// resolve now") — not modeled here.
export type PageKind = "entity" | "cluster" | "source_hierarchy" | "hub" | "front_door";

// ---------------------------------------------------------------------------
// WikiContent port DTOs (primary/driving port; freeze #6, plan-high-level.md
// Contract freeze schedule; spec-wiki.md "Content DTOs"). Plain data,
// Markdown-bodied, never HTML, never a wiki/domain entity, never a framework
// type (architecture rule 10).
// ---------------------------------------------------------------------------

/**
 * `GetPage`'s lookup key. Two forms, because the two real callers need
 * different ones: `wiki/adapters/http`'s page route resolves by the
 * human-facing, redirect-tracked `slug` (spec-wiki.md FR6 — a
 * `wiki.redirect` lookup happens on slug, not on the durable ref, before any
 * 404); a future export adapter walking `GetStructureTree`'s output already
 * has the durable `ref` from each `PageContent.ref` and can skip the
 * slug/redirect hop entirely.
 *
 * JUDGMENT CALL (neither spec-wiki.md nor plan-phase-6.md fixes `GetPage`'s
 * parameter shape beyond naming it `ref` — see this stage's report): this
 * mirrors the existing `{id} | {name, type}` selector-union convention
 * `@knowhow/indexing`'s `ResolveEntityRequest` already uses for the same
 * "look up by durable id, or by a human-facing alternate key" shape, rather
 * than inventing a new pattern.
 */
export type PageRef = { slug: string } | { ref: string };

/** One citation backing a claim in `PageContent.body` (FR4; spec-wiki.md
 * "Outline, fill, self-check" step 2 — "every non-trivial sentence
 * traceable to a specific chunk/summary... at claim granularity").
 * Deliberately NOT `@knowhow/indexing`'s `FactContext` type reused verbatim
 * — wiki/ has no edge to indexing/ at all (Key invariant 6; rule 11) — these
 * are wiki/'s OWN plain fields, populated by the later app-layer stage from
 * the `factContext` that already rides `search/app`'s
 * `CandidateHit`/`ScoredResult`-shaped reads, never re-derived by wiki/
 * itself. */
export interface Citation {
  ref: { type: string; id: string };
  title: string | null;
  url: string | null;
  /** The cited snippet/quote — per-claim citation, not just per-page. */
  quote: string;
  sourceType: string | null;
  trustTier: 1 | 2 | 3 | null;
  epistemicStatus: string | null;
  /** R20d (docs/plans/plan-agent-notes.md Phase 4): present only for a citation from an unverified source (an agent note). */
  unverified?: true;
  origin?: string;
}

export interface MemberEntityRef {
  ref: string; // e.g. "entity:<uuid>" — mcp-server's own ref-string convention
  name: string;
  type: string;
}

export interface Breadcrumb {
  slug: string;
  title: string;
}

export interface PageContent {
  ref: string; // stable ref, e.g. "wikipage:<wiki.page.id>" (spec-wiki.md "Content DTOs")
  slug: string;
  title: string;
  // CommonMark + GFM tables & footnotes — canonical, never HTML, never MDX/a
  // framework-specific format (spec-wiki.md OQ11; the load-bearing
  // pluggability choice).
  body: string;
  citations: Citation[];
  memberEntities: MemberEntityRef[];
  breadcrumbs: Breadcrumb[]; // position in the sidebar tree
  updatedAt: string; // ISO 8601 — a freshness signal, NOT a change event
}

export interface StructureTreeNode {
  slug: string;
  title: string;
  kind: PageKind;
  children: StructureTreeNode[];
}

/** Computed from `wiki.page` (FR2) — no hand-authored nav config. Recursive;
 * also reused verbatim (not redeclared) as `StructureObservationRecord`'s
 * `signature` shape below — spec-wiki.md describes that signature as
 * literally "the sidebar/category tree with page identities, structure-only,
 * prose excluded", i.e. this same shape, computed from a rerun's candidate
 * groupings instead of from committed `wiki.page` rows. */
export interface StructureTree {
  nodes: StructureTreeNode[];
}

/**
 * IDENTICAL to `search/app.Search`'s own output shape, reused verbatim
 * (plan-phase-6.md "3. WikiContent port + its DTOs": matches
 * `packages/search/src/app/dtos.ts`'s `ScoredResult` field-for-field —
 * `{ref, content, score, factContext, summary, matchedExcerpt,
 * relatedEntities}`) so the wiki search box and `knowhow_search` never
 * drift (FR10; Key invariant 3). Reuses the type directly rather than
 * redeclaring it — the same drift-avoidance convention plan-seams.md seam B
 * already establishes for `ChunkEnrichment` — and it is the ONE deliberate
 * cross-module type import in this file, via wiki/'s own frozen
 * `wiki/ -> search/app` edge, never via `@knowhow/indexing` directly.
 *
 * JUDGMENT CALL (see this stage's report): includes the optional
 * `nextCursor` field `search/app.Search` itself returns (but omits `plan`,
 * which search/'s own dtos.ts already documents as "non-wire... for
 * observability only") so the later app-stage's `Search` implementation can
 * pass `search/app.Search`'s own return value through with only a `plan`
 * drop, matching this port's own "shape-compatible... pass straight through
 * with minimal mapping" design note (plan-phase-6.md). spec-wiki.md's own
 * literal DTO listing omits pagination entirely; a future consumer with no
 * use for it can simply ignore the field.
 */
export interface SearchResults {
  results: ScoredResult[];
  nextCursor?: string;
}

/**
 * `WikiContent.answer()`'s return shape (docs/plans/plan-complete-wiki.md
 * Phase 3 — the wiki's opt-in "Ask" experience). Mirrors `SearchResults`'s
 * own shape convention: a discriminated union, not a throw-on-failure shape,
 * one level down from `search/app.SynthesizeAnswer`'s own `AnswerOutcome`
 * (@knowhow/search) — `citations` reuses this file's own `Citation` (above),
 * NOT `search/app`'s narrower `AnswerCitation`, so the "Ask" UI's citation
 * rendering is visually/behaviorally identical to `PageContent.citations`
 * and `SearchResults`, never a third citation shape (plan-complete-wiki.md
 * Phase 3's own "reusing the existing Citation interface" instruction).
 *   - `"answered"` — a synthesized answer with at least the citations the
 *     model actually used, resolved back to this module's own `Citation`
 *     shape (see `app/answer.ts`'s mapping).
 *   - `"abstained"` — insufficient evidence to answer, OR the underlying
 *     synthesis call degraded (timeout/error) — `reason` is a short,
 *     display-safe string either way, never a raw provider error.
 *   - `"no_results"` — no search results at all; the LLM is never called.
 */
export type AnswerResult =
  | { status: "answered"; answer: string; citations: Citation[] }
  | { status: "abstained"; reason: string }
  | { status: "no_results" };

// ---------------------------------------------------------------------------
// StructureStore port DTOs (secondary/driven port; wiki-INTERNAL — this
// port never crosses wiki/'s own module boundary, unlike WikiContent above,
// so it reuses nothing from another module's barrel). One record type + one
// write type per wiki.* table (spec-wiki.md "Data model"; plan-phase-6.md
// "2. wiki schema"). Every timestamp is an ISO 8601 string (rule 10 — no
// framework/driver Date type crosses a port).
// ---------------------------------------------------------------------------

// --- wiki.tenant_config ---

export type TenantConfigStatus = "active" | "go-live-pending";
export type AccessLevel = "public" | "internal" | "restricted" | "confidential";

export interface TenantConfigRecord {
  tenantId: string;
  accessLevel: AccessLevel;
  status: TenantConfigStatus;
  createdAt: string;
  updatedAt: string;
}

// --- wiki.page ---

export type PageStatus = "published" | "draft";
export type PageOrigin = "reconciled" | "manual";

export interface PageRecord {
  id: string;
  tenantId: string;
  slug: string;
  title: string;
  kind: PageKind;
  // JUDGMENT CALL (task brief: "an array or a join table — your call,
  // document it" — see this stage's report): a plain array, not a join
  // table. `member_entity_ids` is wholly owned by its one page (v1 has no
  // query that needs "which page(s) contain entity X" — GetPage only ever
  // needs the forward direction, page -> its members), so a join table would
  // add a table + FK-shaped join for no query this phase actually needs; an
  // array keeps the migration and this port's read/write shape both simpler.
  // Revisit as a join table only if a real "reverse lookup" query surfaces
  // later — see migrations/0002's own header comment.
  memberEntityIds: string[];
  sidebarPath: string;
  status: PageStatus;
  origin: PageOrigin;
  createdAt: string;
  updatedAt: string;
}

/** `upsertPage`'s write shape. No `id` on create (DB-generated); pass an
 * existing `PageRecord.id` to update in place. Entity-overlap reconciliation
 * (spec-wiki.md "Stable identifiers") is what decides create-vs-update
 * BEFORE this DTO is built — not this port's concern. */
export interface PageWrite {
  id?: string;
  slug: string;
  title: string;
  kind: PageKind;
  memberEntityIds: string[];
  sidebarPath: string;
  status: PageStatus;
  origin: PageOrigin;
}

export interface PageListFilter {
  kind?: PageKind;
  status?: PageStatus;
  origin?: PageOrigin;
}

// --- wiki.redirect ---

export interface RedirectRecord {
  id: string;
  tenantId: string;
  oldSlug: string;
  newSlug: string;
  retiredAt: string;
}

export interface RedirectWrite {
  oldSlug: string;
  newSlug: string;
}

// --- wiki.structure_change_proposal ---

export type ProposalStatus = "pending" | "approved" | "rejected";

/**
 * One structural change a proposal's `diff` carries (spec-wiki.md FR9's
 * "diff JSON"; "Reviewer rubric"'s shallow-page/overload diagnostic
 * signals). JUDGMENT CALL (spec-wiki.md/plan-phase-6.md both leave `diff`'s
 * exact shape as "implementation detail" — a bare `JSON` value would satisfy
 * the letter of that, but a structured, still-plain-data shape is strictly
 * more useful to both the later app-layer stage (computing it) and a future
 * admin-review consumer (rendering it) at no extra cost, and it stays fully
 * JSON-serializable (rule 10) — stored verbatim in
 * `wiki.structure_change_proposal.diff`.
 */
export interface StructureDiffEntry {
  page: PageWrite;
  reason: "added" | "merged" | "split" | "moved" | "renamed";
  /** Source page id(s) this entry merges/splits from, when applicable. */
  previousPageIds?: string[];
  /** Slugs this entry retires — feeds `ApproveStructureChangeInput.redirects`
   * (FR6). */
  retiredSlugs?: string[];
  signals: {
    /** spec-wiki.md "Reviewer rubric" — member-entity/chunk count below a
     * configurable floor, or a preview that mostly restates names/paths. */
    shallow?: boolean;
    /** spec-wiki.md "Reviewer rubric" — member-entity set large/heterogeneous
     * enough to warrant a split; when approved, its `hub` page (FR13) is
     * just one more `StructureDiffEntry`/`PageWrite` in the same proposal. */
    overload?: boolean;
  };
}

export interface StructureDiff {
  entries: StructureDiffEntry[];
}

export interface StructureChangeProposalRecord {
  id: string;
  tenantId: string;
  diff: StructureDiff;
  proposedAt: string;
  status: ProposalStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

export interface StructureChangeProposalWrite {
  diff: StructureDiff;
}

/**
 * `approveStructureChange`'s input — the FULL set of `wiki.page` upserts and
 * newly-retired redirects the diff implies, computed by wiki/app BEFORE
 * calling this method. This is what lets the Postgres adapter apply the
 * page changes, write every retired-slug redirect row, AND mark the
 * proposal `approved` in ONE transaction (spec-wiki.md FR6 — "a hard
 * requirement, not best-effort"; FR13 — a split's `hub` page is just one
 * more entry in `pages`, "never applied without it").
 *
 * JUDGMENT CALL (see this stage's report): a bare
 * `approveStructureChange(tenantId, proposalId, reviewedBy)` with no payload
 * could not satisfy FR6/FR13's same-transaction requirement without either
 * the store re-deriving page/redirect writes from the stored `diff` itself
 * (business logic that belongs in wiki/app, not the adapter — rule 2) or a
 * second, separate call (which would defeat the atomicity FR6 demands) — so
 * the atomic unit is expressed explicitly as this method's input instead.
 */
export interface ApproveStructureChangeInput {
  proposalId: string;
  reviewedBy: string;
  /** Every page to upsert, including any new `hub` page (FR13). */
  pages: PageWrite[];
  /** Every redirect to write for a retired slug (FR6). */
  redirects: RedirectWrite[];
  /** Every `wiki.page.id` a merge/split absorbs (the diff's own
   * `StructureDiffEntry.previousPageIds`, collected across every entry) —
   * removed in this SAME transaction so the retiring slug actually stops
   * resolving directly and `redirects` above takes effect (FR6). Without
   * this, the old page row keeps answering its own slug forever, the
   * `wiki.redirect` row it's paired with is never reached (`GetPage` never
   * 404s on it), and the retired page keeps appearing in the sidebar next
   * to its replacement. */
  retiredPageIds: string[];
}

// --- wiki.structure_observation ---

/** One rerun's candidate grouping (spec-wiki.md "Data model": "each
 * candidate grouping's member-entity-id set"). `candidateId` is whatever
 * opaque identifier that rerun's clustering assigned (e.g. that rerun's own
 * summary/community id) — NOT trusted as stable across reruns
 * (spec-wiki.md "Stable identifiers": entity-overlap reconciliation exists
 * precisely because these ids are not); it exists only so one rerun's own
 * groupings are distinguishable from each other within that rerun. */
export interface CandidateGrouping {
  candidateId: string;
  memberEntityIds: string[];
}

export interface StructureObservationRecord {
  id: string;
  tenantId: string;
  observedAt: string;
  rerunRef: string; // which RAPTOR/GraphRAG batch-layer rerun this snapshot came from
  groupings: CandidateGrouping[];
  // The derived structural signature — reuses StructureTree verbatim (see
  // that type's own doc comment) rather than inventing a second tree shape
  // for the same "sidebar/category tree with page identities" data.
  signature: StructureTree;
}

/** `writeObservation`'s write shape. Idempotent per `(tenantId, rerunRef)` —
 * re-observing the same rerun overwrites, never duplicates, enforced by
 * `wiki.structure_observation`'s `UNIQUE (tenant_id, rerun_ref)` constraint
 * (migrations/0005); the adapter implements this as an upsert. */
export interface StructureObservationWrite {
  rerunRef: string;
  groupings: CandidateGrouping[];
  signature: StructureTree;
}

export interface ListObservationsOpts {
  /** Trailing-window read — the reruns since the last reconciliation
   * (spec-wiki.md "Structure review" step 1). Omit for "every observation on
   * record" (e.g. a from-scratch EvaluateGoLiveReadiness read for a brand
   * new tenant). Rows return newest-`observedAt`-first either way. */
  limit?: number;
}

/**
 * `activateTenant`'s return — the tenant's freshly-`active` config plus the
 * `front_door` page created (or already-existing, on an idempotent repeat
 * call) in the SAME transaction (spec-wiki.md FR12 — "exactly once... is
 * what makes it a singleton"; enforced at the DB level by `wiki.page`'s
 * partial unique index on `(tenant_id) WHERE kind = 'front_door'`,
 * migrations/0002 — not just an app-level check).
 */
export interface ActivateTenantResult {
  tenantConfig: TenantConfigRecord;
  frontDoorPage: PageRecord;
}
