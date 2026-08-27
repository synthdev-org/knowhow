// Port interfaces owned by wiki/domain (architecture rule 3: "ports are
// interfaces owned by the domain, not the adapter"). docs/plans/plan-phase-6.md
// "3. WikiContent port + its DTOs" and its "StructureStore" deliverable.
//
// Two ports, mirroring spec-wiki.md's "Pluggability" section's own framing:
//   - WikiContent — PRIMARY/DRIVING port. External callers (wiki/adapters/
//     http's JSON API, a future export adapter) call IN through it to reach
//     wiki/app. Implemented by wiki/app (a later stage).
//   - StructureStore — SECONDARY/DRIVEN port. wiki/app calls OUT through it,
//     to Postgres. Implemented by wiki/adapters/postgres (a later, PARALLEL
//     stage, against exactly this interface — see this stage's report).
//
// Neither is built (app/adapters) this stage — only the interfaces, so both
// the app-layer stage and the Postgres-adapter stage can build against a
// frozen shape independently (rule-testing rule 4: fakes/mocks only at
// ports — this is exactly that seam).

import type {
  ActivateTenantResult,
  AnswerResult,
  ApproveStructureChangeInput,
  ListObservationsOpts,
  PageContent,
  PageListFilter,
  PageRecord,
  PageRef,
  PageWrite,
  QueryContext,
  RedirectRecord,
  RedirectWrite,
  SearchOpts,
  SearchResults,
  StructureChangeProposalRecord,
  StructureChangeProposalWrite,
  StructureObservationRecord,
  StructureObservationWrite,
  StructureTree,
  TenantConfigRecord,
  TenantConfigStatus,
} from "./dtos.js";

// -----------------------------------------------------------------------
// WikiContent — wiki/'s PRIMARY/DRIVING port (architecture rule 3;
// spec-wiki.md "Pluggability" — "the single pluggability boundary every
// consumer... depends on"). Freeze #6 (plan-high-level.md Contract freeze
// schedule). The reference display UI, the thin JSON API
// (wiki/adapters/http), and any future export adapter
// (Docusaurus/Confluence/MkDocs, not built v1) are all just consumers of
// this one contract (Key invariant 4) — never another module directly;
// wiki/'s own barrel is the only door in (rule 14).
// -----------------------------------------------------------------------
export interface WikiContent {
  /**
   * Live-synthesizes (never reads a stored body — guiding principle 4) the
   * page identified by `ref`, from its `wiki.page.member_entity_ids`'s
   * CURRENT content fetched via `search/app`, through enrichment/'s
   * `PageSynthesizer` arm (spec-wiki.md "Page synthesis"). `hub`/
   * `front_door` pages carry no member-entity claims and skip synthesis
   * entirely, assembled directly from the current `wiki.page` set/structure
   * tree instead (spec-wiki.md "Hub and front-door pages").
   */
  getPage(ref: PageRef, queryContext: QueryContext): Promise<PageContent>;

  /** Computed from `wiki.page` (FR2) — no hand-authored nav config. */
  getStructureTree(queryContext: QueryContext): Promise<StructureTree>;

  /**
   * The SAME in-process `search/app.Search` call `knowhow_search` uses
   * (FR10; Key invariant 3 — "the search box and MCP search cannot drift").
   * This method's signature is deliberately shape-compatible with
   * `search/app.Search(query, queryContext, opts)` so the later app-layer
   * implementation is a near-direct pass-through, not a re-implementation.
   */
  search(query: string, queryContext: QueryContext, opts: SearchOpts): Promise<SearchResults>;

  /**
   * The wiki's opt-in "Ask" experience (docs/plans/plan-complete-wiki.md
   * Phase 3) — backed by the SAME in-process `search/app.SynthesizeAnswer`
   * call (Phase 2), reused here rather than reimplemented, mirroring how
   * `search` above reuses `search/app.Search` verbatim. Additive to this
   * port (Compatibility & rollout: "an additive interface method... every
   * existing WikiContent consumer is unaffected") — deliberately shape-
   * compatible with `search` (same `(query, queryContext, opts)` signature)
   * so the later app-layer implementation is a near-direct pass-through,
   * not a re-implementation.
   */
  answer(query: string, queryContext: QueryContext, opts: SearchOpts): Promise<AnswerResult>;
}

// -----------------------------------------------------------------------
// StructureStore — wiki/'s SECONDARY/DRIVEN port (architecture rule 3),
// owned by wiki/domain, implemented by wiki/adapters/postgres (a later,
// PARALLEL stage — NOT built this stage; this file only declares the
// interface), called by wiki/app's use cases (also a later, PARALLEL stage)
// against a FAKE in their own unit tests (rule-testing rule 4). Covers
// every read/write the five wiki.* tables (migrations/, this same stage)
// need across every wiki/app use case: ObserveStructure,
// ReconcileStructure, ProposeStructureChange, ApproveStructureChange,
// RejectStructureChange, EvaluateGoLiveReadiness, and WikiContent's own
// GetPage/GetStructureTree.
//
// Every method is plain-DTO-in-plain-DTO-out (rule 10) — no query-builder
// leakage, no ORM/driver types. Every method takes an explicit `tenantId`
// (the named-DTO-field convention spec-tenancy.md already established,
// reused verbatim by every other tenant-scoped port in this repo) even
// though the real Postgres adapter ALSO relies on RLS as the fail-closed
// backstop for the SAME reason tenancy/'s own rls-template.ts documents:
// defense in depth, not a substitute for application-level filtering.
// -----------------------------------------------------------------------
export interface StructureStore {
  // --- wiki.tenant_config ---

  getTenantConfig(tenantId: string): Promise<TenantConfigRecord | null>;

  /** Upserts a tenant's own config row — the writer of `access_level` and a
   * tenant's INITIAL `status` (go-live setup). Distinct from
   * `activateTenant` below, which is the ONLY writer of the
   * go-live-pending -> active transition itself — kept separate so nothing
   * can bypass that transition's atomicity/idempotency guarantee via a
   * generic status setter. */
  upsertTenantConfig(
    tenantId: string,
    accessLevel: string,
    status: TenantConfigStatus,
  ): Promise<TenantConfigRecord>;

  /**
   * `EvaluateGoLiveReadiness`'s go-live-pending -> active flip (FR7) +
   * `front_door` singleton creation (FR12), atomically, in ONE transaction
   * (see `ActivateTenantResult`'s doc comment in dtos.ts). Idempotent: a
   * second call once the tenant is already `active` returns the existing
   * config + existing front_door page, creating nothing new — enforced at
   * the DB level by `wiki.page`'s partial unique index on `(tenant_id)
   * WHERE kind = 'front_door'` (migrations/0002), not just an app-level
   * check, so even a concurrent double-activation cannot create a
   * duplicate.
   */
  activateTenant(tenantId: string, frontDoorPage: PageWrite): Promise<ActivateTenantResult>;

  // --- wiki.page ---

  getPage(tenantId: string, ref: PageRef): Promise<PageRecord | null>;

  listPages(tenantId: string, filter?: PageListFilter): Promise<PageRecord[]>;

  /** A direct, non-approval-gated `wiki.page` write. The two callers this
   * stage anticipates: (a) `ApproveStructureChange`'s own atomic-apply path
   * uses `approveStructureChange` below instead (never this method — every
   * RECONCILIATION-driven structural change is gate-reviewed, FR5/FR8); (b)
   * an administrative pin/unpin (`origin` flip between `manual`/
   * `reconciled`, FR11's "a manual-origin page is excluded... until
   * unpinned") or a sidebar-path correction is a direct edit, not a
   * structural add/merge/split/move/rename, so it does not need the
   * proposal gate at all. JUDGMENT CALL (see this stage's report): exposed
   * here rather than folded only into `approveStructureChange`, so a future
   * direct-edit use case has somewhere to land without widening that
   * method's transactional shape. */
  upsertPage(tenantId: string, page: PageWrite): Promise<PageRecord>;

  // --- wiki.redirect ---

  getRedirect(tenantId: string, oldSlug: string): Promise<RedirectRecord | null>;

  writeRedirect(tenantId: string, redirect: RedirectWrite): Promise<RedirectRecord>;

  // --- wiki.structure_change_proposal ---

  createProposal(tenantId: string, proposal: StructureChangeProposalWrite): Promise<StructureChangeProposalRecord>;

  listPendingProposals(tenantId: string): Promise<StructureChangeProposalRecord[]>;

  getProposal(tenantId: string, proposalId: string): Promise<StructureChangeProposalRecord | null>;

  /**
   * Applies `input.pages` + `input.redirects` to `wiki.page`/`wiki.redirect`
   * AND marks the proposal `approved`, all in ONE transaction (FR6 — "a hard
   * requirement, not best-effort"; FR13 — a split's `hub` page is just one
   * more entry in `input.pages`, "never applied without it"). See
   * `ApproveStructureChangeInput`'s doc comment in dtos.ts for why the full
   * payload, not just an id, crosses here.
   */
  approveStructureChange(tenantId: string, input: ApproveStructureChangeInput): Promise<StructureChangeProposalRecord>;

  /** Marks the proposal `rejected`; applies nothing to `wiki.page`/
   * `wiki.redirect` (spec-wiki.md "Structure review" step 5). */
  rejectStructureChange(
    tenantId: string,
    proposalId: string,
    reviewedBy: string,
  ): Promise<StructureChangeProposalRecord>;

  // --- wiki.structure_observation ---

  /** Idempotent per `(tenantId, rerunRef)` — see
   * `StructureObservationWrite`'s doc comment in dtos.ts; the adapter
   * implements this as an upsert against `wiki.structure_observation`'s
   * `UNIQUE (tenant_id, rerun_ref)` constraint (migrations/0005). */
  writeObservation(tenantId: string, observation: StructureObservationWrite): Promise<StructureObservationRecord>;

  /** The trailing-window read the persistence bar (spec-wiki.md "Structure
   * review") and `EvaluateGoLiveReadiness` (spec-wiki.md "Go-live
   * readiness") both compute over — newest-`observedAt`-first;
   * `opts.limit` bounds the window (omit for the full accumulated
   * history). */
  listObservations(tenantId: string, opts?: ListObservationsOpts): Promise<StructureObservationRecord[]>;
}
