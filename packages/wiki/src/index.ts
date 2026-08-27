// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports; nothing outside wiki/ may deep-import past this
// file). This slice (docs/plans/plan-phase-6.md's wiki/domain-only slice)
// exports the WikiContent/StructureStore port interfaces and every DTO they
// need. wiki/app and wiki/adapters (later, parallel stages) are additive to
// this barrel, never a replacement for it.

export type {
  AccessLevel,
  ActivateTenantResult,
  AnswerResult,
  ApproveStructureChangeInput,
  Breadcrumb,
  CandidateGrouping,
  Citation,
  ListObservationsOpts,
  MemberEntityRef,
  PageContent,
  PageKind,
  PageListFilter,
  PageOrigin,
  PageRecord,
  PageRef,
  PageStatus,
  PageWrite,
  ProposalStatus,
  QueryContext,
  RedirectRecord,
  RedirectWrite,
  ScoredResult,
  SearchOpts,
  SearchResults,
  StructureChangeProposalRecord,
  StructureChangeProposalWrite,
  StructureDiff,
  StructureDiffEntry,
  StructureObservationRecord,
  StructureObservationWrite,
  StructureTree,
  StructureTreeNode,
  TenantConfigRecord,
  TenantConfigStatus,
} from "./domain/dtos.js";

export type { StructureStore, WikiContent } from "./domain/ports.js";

// docs/plans/plan-complete-wiki.md Phase 4 — Confluence export config admin
// (domain-only exports), additive to the domain-only exports above.
export type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
  ConfluenceExportConfigStatus,
  ConfluenceExportConfigStore,
  CreateConfluenceExportConfigInput,
  DisableConfluenceExportConfigInput,
  InsertConfluenceExportConfigRecord,
  UpdateConfluenceExportConfigInput,
  UpdateConfluenceExportConfigRecord,
  Clock,
} from "./domain/confluence-export-config.js";
export { DEFAULT_CLOCK, DEFAULT_EXPORT_LEASE_DURATION_MS, isExportLeaseActive } from "./domain/confluence-export-config.js";
export type { ConfluenceExportCredentialCipher } from "./domain/confluence-export-credential-cipher.js";

// docs/plans/plan-complete-wiki.md Phase 5 — Confluence write client +
// page-map store domain ports, additive to the domain-only exports above.
export type {
  ConfluencePageRef,
  ConfluenceExportPageMapRecord,
  ConfluenceExportPageMapStore,
  ConfluenceWriteClient as ConfluenceWriteClientPort,
  ConfluenceWriteClientConfig,
  CreateConfluenceWriteClient,
  UpsertConfluenceExportPageMapInput,
} from "./domain/confluence-export-ports.js";

// app/ — wiki/'s use cases (this slice, plan-phase-6.md's wiki/app-only
// slice), additive to the domain-only exports above. Implements WikiContent
// (GetPage/GetStructureTree/Search) plus the structure-management use cases
// (ObserveStructure/ReconcileStructure/ProposeStructureChange/
// ApproveStructureChange/RejectStructureChange/EvaluateGoLiveReadiness).
// wiki/adapters/postgres's real StructureStore (a parallel sibling stage) is
// NOT exported from this barrel — that adapter wires against the
// `StructureStore` port above, not through app/'s own exports.
export {
  DEFAULT_GETPAGE_SEARCH_LIMIT,
  GetPage,
  type GetPageDeps,
  MAX_MEMBER_ENTITY_RESOLUTIONS,
} from "./app/get-page.js";
export { GetStructureTree, type GetStructureTreeDeps } from "./app/get-structure-tree.js";
export { Search, type SearchDeps } from "./app/search.js";
export { Answer, type AnswerDeps } from "./app/answer.js";
export {
  OBSERVE_STRUCTURE_MAX_PAGES,
  OBSERVE_STRUCTURE_PAGE_SIZE,
  ObserveStructure,
  type ObserveStructureDeps,
} from "./app/observe-structure.js";
export {
  DEFAULT_JACCARD_MIN,
  DEFAULT_MIN_PERSISTENCE,
  DEFAULT_OVERLOAD_MAX_MEMBERS,
  DEFAULT_RECONCILE_WINDOW,
  DEFAULT_SHALLOW_MIN_MEMBERS,
  ReconcileStructure,
  type ReconcileStructureConfig,
  type ReconcileStructureDeps,
} from "./app/reconcile-structure.js";
export { ProposeStructureChange, type ProposeStructureChangeDeps } from "./app/propose-structure-change.js";
export { ApproveStructureChange, type ApproveStructureChangeDeps } from "./app/approve-structure-change.js";
export { RejectStructureChange, type RejectStructureChangeDeps } from "./app/reject-structure-change.js";
export {
  DEFAULT_MAX_DRIFT_PCT,
  DEFAULT_MIN_STABLE_RUNS,
  EvaluateGoLiveReadiness,
  type EvaluateGoLiveReadinessConfig,
  type EvaluateGoLiveReadinessDeps,
  type EvaluateGoLiveReadinessOpts,
  type EvaluateGoLiveReadinessResult,
} from "./app/evaluate-go-live-readiness.js";
export { OnboardWikiTenant, type OnboardWikiTenantDeps } from "./app/onboard-wiki-tenant.js";

export { jaccardSimilarity, isSameGrouping, bestJaccardMatch } from "./app/jaccard.js";
export { buildStructureTree, topLevelDriftFraction } from "./app/structure-tree.js";
export { toPageRefString, pageMatchesRef, describePageRef, wikiPageIdFromRef } from "./app/page-ref.js";
export {
  NoSynthesizableContentError,
  PageNotFoundError,
  ProposalNotFoundError,
  ProposalNotPendingError,
  TenantConfigNotFoundError,
  ValidationError,
  ConfluenceExportConfigAlreadyExistsError,
  ConfluenceExportConfigNotFoundError,
  ExportInProgressError,
} from "./app/errors.js";

// docs/plans/plan-complete-wiki.md Phase 4 — Confluence export config admin
// use cases + composing service, additive to the app/ exports above.
export { CreateConfluenceExportConfig, MIN_API_TOKEN_LENGTH, validateConfluenceExportConfigFields, type CreateConfluenceExportConfigDeps } from "./app/create-confluence-export-config.js";
export { UpdateConfluenceExportConfig, type UpdateConfluenceExportConfigDeps } from "./app/update-confluence-export-config.js";
export { DisableConfluenceExportConfig, type DisableConfluenceExportConfigDeps } from "./app/disable-confluence-export-config.js";
export { ConfluenceExportConfigAdminService, type ConfluenceExportConfigAdminServiceDeps } from "./app/confluence-export-config-admin.js";

// docs/plans/plan-complete-wiki.md Phase 5 — the export walk use case,
// additive to the app/ exports above.
export {
  RunConfluenceExport,
  type RunConfluenceExportDeps,
  type RunConfluenceExportInput,
  type RunConfluenceExportOutcome,
  type RunConfluenceExportResult,
} from "./app/run-confluence-export.js";

// adapters/postgres/ — the StructureStore port's Postgres implementation
// (this stage), reusing the same PgPool/TenantPoolMap/tenant-scoped-connection
// pattern as every other Postgres adapter in this repo (architecture rule 5
// — wired at the composition root, never self-constructed). Additive to the
// domain-only exports above.
export { PgStructureStore } from "./adapters/postgres/pg-structure-store.js";
export type { PgConnection, PgPool, PgPoolClient, TenantPoolMap } from "./adapters/postgres/pg-pool.js";
// docs/plans/plan-complete-wiki.md Phase 4.
export { PgConfluenceExportConfigStore } from "./adapters/postgres/pg-confluence-export-config-store.js";
// docs/plans/plan-complete-wiki.md Phase 5.
export { PgConfluenceExportPageMapStore } from "./adapters/postgres/pg-confluence-export-page-map-store.js";

// adapters/crypto/ — the ConfluenceExportCredentialCipher port's production
// AES-256-GCM implementation (docs/plans/plan-complete-wiki.md Phase 4).
export {
  WikiConfluenceExportCredentialCipher,
  WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY_BYTES,
  type WikiConfluenceExportCredentialCipherDeps,
} from "./adapters/crypto/wiki-confluence-export-credential-cipher.js";

// adapters/export/confluence/ — the Confluence write-path adapters
// (docs/plans/plan-complete-wiki.md Phase 5), additive to the adapters/
// exports above. `ConfluenceWriteClient` here is the CONCRETE class
// implementing the `ConfluenceWriteClientPort` domain port above (deliberate
// same-name convention — see domain/confluence-export-ports.ts's own header
// comment); the composition root (a later phase) constructs instances of it
// via a `CreateConfluenceWriteClient` factory, one per tenant.
export { ConfluenceWriteClient, type ConfluenceWriteClientDeps, type FetchImpl } from "./adapters/export/confluence/confluence-write-client.js";
export {
  isAllowedConfluenceBaseUrlInProduction,
  type IsAllowedConfluenceBaseUrl,
} from "./adapters/export/confluence/confluence-base-url-guard.js";
// Test-only — the fake Confluence server (confluence-test-server.ts's own
// header comment: used by this module's own integration test AND, UNCHANGED,
// by a later phase's E2E). Exported so a consumer outside this module (e.g.
// apps/server's own E2E suite) can reach it through the barrel rather than a
// deep import past it (architecture rule 14).
export {
  startFakeConfluenceServer,
  type FakeConfluencePage,
  type FakeConfluenceServer,
  type FakeConfluenceServerTlsOptions,
  type SeedFakeConfluencePageInput,
  type StartFakeConfluenceServerOptions,
} from "./adapters/export/confluence/confluence-test-server.js";

// adapters/scheduler/ — wiki/'s own interval-loop driver for the Confluence
// export batch job (docs/plans/plan-complete-wiki.md Phase 6), additive to
// the adapters/ exports above.
export {
  ConfluenceExportScheduler,
  nodeConfluenceExportIntervalTick,
  type ConfluenceExportSchedulerOptions,
  type RunConfluenceExportPort,
  type ScheduleConfluenceExportTick,
  type ScheduledConfluenceExportTick,
} from "./adapters/scheduler/confluence-export-scheduler.js";

// adapters/http/ — wiki/'s ONE HTTP surface (this stage, plan-phase-6.md
// "7. The HTTP edge + WikiRequestResolver"): a thin JSON API + a reference
// display app, mirroring mcp-server/'s own dedicated-HTTP-server pattern
// (its own `node:http` server, not a sub-route on a shared Express app —
// see wiki-http-server.ts's own header comment). The composition root
// (apps/server) constructs `WikiServerDeps` from other modules' already-
// constructed instances (architecture rule 5) and calls
// `createWikiServer(deps, options).server.listen(port)`.
export { createWikiServer, rateLimiterFor, type WikiHttpServerOptions } from "./adapters/http/wiki-http-server.js";
export type { AnswerPort, GetPagePort, GetStructureTreePort, RateLimiter, SearchPort, WikiServerDeps } from "./adapters/http/ports.js";
export {
  DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
  DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_RATE_LIMIT_CAPACITY,
  DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
  TokenBucketRateLimiter,
} from "./adapters/http/rate-limiter.js";
export { WikiAuthError } from "./adapters/http/wiki-auth-error.js";
