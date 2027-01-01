// composition root — wires every port to its adapter for this deployable (architecture rule 5)
//
// Phase 1 (docs/plans/plan-phase-1.md "Cross-module wiring (composition root
// additions)") filled in the six shared-leaf modules' real wiring (d.1-d.4).
// Phase 2 (docs/plans/plan-phase-2.md "Cross-module wiring") filled in
// d.5-d.7 for real: enrichment/, embedding/, and indexing/'s Tokenizer/
// Chunker/DocumentIngestService + Postgres adapters. Phase 3
// (docs/plans/plan-phase-3.md "Cross-module wiring (composition-root
// additions)") filled in d.8 for real: the connector registry, the
// sync-state Postgres + scheduler adapters, and RunDueSyncs/TriggerFullSync.
// Phase 4 (docs/plans/plan-phase-4.md "Cross-module wiring") now fills in
// d.9-d.10 for real: indexing/'s second public port (`IndexQuery`), search/'s
// Search/GetRef/GetRelated use cases, and mcp-server/'s HTTP transport —
// this is the first time the full MVP read+write graph is wired in one
// place (Milestone M2's "full-graph composition root").
//
// Rule-5 corollary this file demonstrates: `apps/server` is the one place in
// the repo allowed to import more than one package's barrel
// (`tools/module-graph.json` / `.dependency-cruiser.cjs`, D6, encode
// `apps/server -> (any package)` as the sole unrestricted edge). Every other
// package may only import the specific barrels `spec-modules.md`'s graph
// allows it. Grep for `from "@knowhow/` across the repo to confirm this file
// is the only multi-barrel importer.

import { Pool } from "pg";
import { metrics, trace, type Meter } from "@opentelemetry/api";

// --- a. OTel SDK bootstrap — FIRST, so everything downstream is traced once
// real spans exist (D8). Must run before any other module is imported for
// side effects.
import { initOtel } from "./bootstrap/otel.js";
import { describeSearchSourceTypes, recordQueryOutcomeCount, recordResultSourceTypes } from "./search-source-type-observability.js";

// --- c. Migration runner (D5) — real code, produced by the Runner & CI
// stage. Not reimplemented here, only invoked. (It applies the
// platform-bootstrap extension DDL itself, ahead of every module's own
// migrations — seam K — so this file does not call that separately.)
import { type ExtraMigrationModule, runMigrations } from "./bootstrap/migrate.js";
import { AUDIT_TICK_INTERVAL_MS, startAuditTick } from "./bootstrap/audit-tick.js";
import { registerAuditEmitInFlightGauge } from "./bootstrap/audit-emit-gauge.js";
import { loadSsoPlugin } from "./bootstrap/sso-plugin.js";
import { makePluginCounter, registerSsoPluginInfo } from "./bootstrap/sso-plugin-metrics.js";
import { startSsoAttemptPurge } from "./bootstrap/sso-purge.js";
import { loadGroupDirectoryConfig } from "./config/group-directory.config.js";
import { legacySsoEnvNames, loadSsoPluginConfig } from "./config/sso-plugin.config.js";
import { isAllowedHostInProduction } from "@knowhow/net-guards";
import { SSO_PLUGIN_API_VERSION, type AuditPlugin, type GroupDirectoryPort, type SsoAdminPort, type SsoLoginPort, type SsoPluginDeps } from "@knowhow/tier1-ports";
import { makeDenseArmRecorder, probeEfSearch, probeIterativeScan } from "./bootstrap/hnsw-ef-search-probe.js";

// --- per-module config loaders (D3, rule 13). Each reads only its own
// module's env-var namespace.
import { loadTenancyConfig } from "./config/tenancy.config.js";
import { loadLlmUsageConfig } from "./config/llm-usage.config.js";
import { loadLlmProviderConfig, type LlmProviderConfig } from "./config/llm-provider.config.js";
import { loadEmbeddingConfig } from "./config/embedding.config.js";
import { loadRerankingConfig } from "./config/reranking.config.js";
import { loadEnrichmentConfig } from "./config/enrichment.config.js";
import { loadIdentityConfig } from "./config/identity.config.js";
import { createLlmSkippedRecorder, createWikiRestrictedRecorder } from "./indexing-policy-observability.js";
import { buildDedupDeps, dedupSaltId } from "./dedup-observability.js";
import { createAgeMirrorRetryRecorder } from "./age-mirror-observability.js";
import { createSyncMetrics } from "./sync-observability.js";
import { buildChunkerOverrides, loadIndexingConfig } from "./config/indexing.config.js";
import { loadCodeAnalysisConfig } from "./config/code-analysis.config.js";
import { allowedRootsFor, loadCodeRootsConfig } from "./config/code-roots.config.js";
import { agentNotesSourcedPushSource, agentNotesSourcedPushSourceWith, RuntimeNotePusher } from "@knowhow/agent-notes";
import { loadAgentNotesConfig } from "./config/agent-notes.config.js";
import { createCredentialDefaultScopesApplied, createCredentialDefaultScopesIssued, createProjectsResourceReadHook, createSearchAnnotationHooks } from "./search-observability.js";
import { loadUnverifiedSources, recordResultsReturned, seedCursorRejectedLabels, seedResultSourceLabels } from "./search-result-source-observability.js";
import { loadProjectsConfig } from "./config/projects.config.js";
import { createMemoryWritePort } from "./agent-notes-runtime/memory-write-port.js";
import { composeMemoryCosting } from "./agent-notes-runtime/compose-memory-costing.js";
import { composeObservationsScheduler } from "./agent-notes-runtime/compose-observations.js";
import { createMemberGroups } from "./agent-notes-runtime/member-groups.js";
import { createAccountsMemberCounters, createGroupInstruments, createGroupDirectoryInstruments, createGroupReconcileInstruments, createAgentKeyIssuedCounter, createAgentKeyRevokedCounter, createAgentKeyResolvedCounter, createAgentKeyRejectedCounter, createAgentNotesTelemetry, createMemoryToolInstruments, createReflectInstruments, createDeleteDeliveredInstruments, createDeliverLagHistogram, createEnrichmentBlockedCounter, createPolicyStampErrorHandler, createMemoryVisibilityInstruments, MEMORY_SURFACES, MEMORY_VIEWER_KINDS, createGroupLookupCounter, createGroupLookupDuration, registerAgentNotesConfigInfo, registerAgentNotesGauges, registerAgentNotesSchedulerInfo, registerGroupReconcileSchedulerInfo, schedulerInfoState, EXPIRED_BACKLOG_CAP, createObservationInstruments, observationsSchedulerState, registerObservationsSchedulerInfo } from "./agent-notes-runtime/agent-notes-metrics.js";
import { composeAgentNotesExpiryScheduler, composeGroupReconcileScheduler, composeAgentNotesLimiters, composeAgentNotesUseCases, consoleNotesLogger, startAgentNotesListener } from "./agent-notes-runtime/compose-agent-notes.js";
import { withAgentNotesContextDefaults } from "./agent-notes-runtime/context-defaults.js";
import { loadProjectsGithubConfig } from "./config/projects-github.config.js";
import { loadProjectsCredentialedConfig } from "./config/projects-credentialed.config.js";
import { composeProjectsCredentialed, composeProjectsProtector } from "./projects-runtime/compose-projects-credentialed.js";
import { composeProjectsGithub } from "./projects-runtime/compose-projects-github.js";
import { loadConnectorsConfig } from "./config/connectors.config.js";
import { loadConnectorsWebhookConfig } from "./config/connectors-webhook.config.js";
import { loadMcpServerConfig } from "./config/mcp-server.config.js";
import { buildRankingWeights, buildSearchTuning, checkMultiQueryCompatibility, evidenceStartupMessages, loadSearchConfig } from "./config/search.config.js";
import { createQueryOutcomeRecorder } from "./search-query-duration-observability.js";
import { loadWikiConfig } from "./config/wiki.config.js";
import { loadSkillsConfig } from "./config/skills.config.js";
import { randomUUID } from "node:crypto";

import { loadAccountsConfig } from "./config/accounts.config.js";
import { loadActivityConfig } from "./config/activity.config.js";
import { loadAdminConfig } from "./config/admin.config.js";
import { loadReconciliationConfig } from "./config/reconciliation.config.js";
import { loadConventionsConfig } from "./config/conventions.config.js";
import { composeConventions } from "./conventions-runtime/compose-conventions.js";
import { createConventionsTelemetry } from "./conventions-runtime/conventions-metrics.js";

// --- Phase 1 real imports — the six shared-leaf modules now export real
// ports/adapters, so these are real (non-type-only) imports of exactly the
// symbols this file constructs, per the Phase 0 stub comment's own plan.
import { PgTenantLister, PgTenantProvisioner, PgTenantResolver, type TenantProvisioner, type TenantResolver } from "@knowhow/tenancy";
import { GetTotalCost, GetUsageSummary, ListUsageEntries, PgUsageQuery, PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import {
  BedrockChatModel,
  FeihoaChatModel,
  InstrumentedChatModel,
  LmStudioChatModel,
  VertexChatModel,
  type ChatModel,
  type RawChatModel,
} from "@knowhow/llm-provider";
import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import type { Reranker } from "@knowhow/reranking";
import { LlmEnricher } from "@knowhow/enrichment";
import {
  ApiKeyResolver,
  DispatchingIdentityResolver,
  JwksOAuthTokenVerifier,
  OAuthResolver,
  RegisterOAuthClient,
  PgAgentKeyIssuer,
  PgAgentKeyLister,
  PgAgentKeyRevoker,
  PgApiKeyLister,
  PgApiKeyIssuer,
  PgApiKeyRevoker,
  PgApiKeyStore,
  PgOAuthClientLister,
  PgOAuthClientRevoker,
  PgOAuthClientStore,
  AgentKeyResolver,
  PgAgentKeyStore,
  PgWebhookTokenIssuer,
  PgWebhookTokenLister,
  PgWebhookTokenRevoker,
  PgWebhookTokenStore,
  PgWikiIngressIssuer,
  PgWikiIngressStore,
  WebhookTokenResolver,
  WikiRequestResolver,
  type IdentityResolver,
} from "@knowhow/identity";

// --- Phase 2 real imports — indexing/'s domain/app/adapters now export real
// symbols (docs/plans/plan-phase-2.md "Cross-module wiring"); this stage
// wires the connector-facing DocumentIngest port + its Tokenizer/Chunker/
// Postgres-adapter dependencies.
//
// Phase 5 Layer 4 read-arm addition (docs/plans/plan-phase-5.md "Search-side
// arm unlocked — P3"): `AgeGraphStore`, the concrete `GraphStore` adapter
// `IndexQuery.neighbors`' depth > 1 arm delegates to (architecture rule 5 —
// wired here, at the edge; `PgIndexQuery` itself only ever imports the
// `GraphStore` port type, never AGE cypher — rule 14 containment).
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  // GetDocumentSummaries (additive, docs/plans/plan-manage-confluence-
  // index.md WP3) — implements DocumentSummaryReader; NOT part of
  // DocumentIngestService (architecture rule 14, a distinct report-facing
  // consumer relationship), wired directly below for accounts/'s
  // GetConfluencePageReport.
  GetDocumentSummaries,
  PgDocumentCatalog,
  PgNoteCorpusReader,
  PgDocumentStore,
  PgIndexQuery,
  type Chunker,
  type ContextDefaults,
  type DocumentIngest,
  type DocumentStore,
  type GraphStore,
  type IndexQuery,
  type Tokenizer,
} from "@knowhow/indexing";

// --- docs/plans/plan-code-ast-analysis.md Phase 3 real import —
// `code-analysis/`'s one concrete `CodeParser` implementation. No kill
// switch (decided 2026-09-07, this system has never been deployed): wired
// unconditionally into `IndexDocument`/`ReindexDocument` below, the same way
// any other already-decided dependency is wired (see d.7's own comment for
// where). `code-analysis/` is otherwise a leaf module with no other
// consumer in this file.
import {
  TreeSitterCodeParser,
  TypeScriptCrossFileResolver,
  PhpCrossFileResolver,
  GoCrossFileResolver,
  PythonCrossFileResolver,
  // docs/plans/plan-extend-graph.md Phase 9 (Workstream C, JVM cluster) additions.
  JavaCrossFileResolver,
  KotlinCrossFileResolver,
  SUPPORTED_LANGUAGE_FAMILIES,
  type CodeParseFailureContext,
  type CodeParseFailureReason,
} from "@knowhow/code-analysis";

// --- Phase 5 Layer 3 real imports — indexing/'s RAPTOR batch job
// (docs/plans/plan-phase-5.md "Layer 3 — RAPTOR summaries"). NOT part of
// DocumentIngest — a background job with its own store/cluster-engine
// adapters and its own composition-root-wired loop (spec-modules.md
// "Background work": no shared scheduler module).
import { BuildRaptorTree, PgRaptorStore, RaptorScheduler, UmapGmmClusterEngine } from "@knowhow/indexing";

// --- Phase 5 Layer 4 real imports — indexing/'s community-detection batch
// job (docs/plans/plan-phase-5.md "The community-detection batch job
// (indexing-owned)"). Same background-job status as RAPTOR above: its own
// store adapter + its own composition-root-wired loop (spec-modules.md
// "Background work": no shared scheduler module), a SEPARATE scheduler class
// from RaptorScheduler (see community-detection-scheduler.ts's own header
// comment for why).
import { CommunityDetectionScheduler, DetectCommunities, PgCommunityStore } from "@knowhow/indexing";

// --- docs/plans/plan-code-ast-analysis.md Phase 4 real imports —
// indexing/'s cross-file-resolution batch job. Same background-job status as
// RAPTOR/community-detection above: its own store adapters + its own
// composition-root-wired loop (spec-modules.md "Background work"), a THIRD,
// genuinely distinct scheduler class from RaptorScheduler/
// CommunityDetectionScheduler (see resolution-scheduler.ts's own header
// comment for why: per-tenant CONTAINER DISCOVERY plus per-container
// timeout/isolation, not just "run execute(tenantID) per configured
// tenant"). `CodeAnalysisWorkerThreadRunner`/`PgCodeResolutionCursorStore`
// are this phase's own new adapters; `TypeScriptCrossFileResolver`
// (imported alongside `TreeSitterCodeParser` above) is `@knowhow/code-
// analysis`'s Phase-4 resolver (TS/JS only this phase — Phase 5 adds PHP/
// Go/Python to the SAME `crossFileResolvers` list, no orchestration change
// here).
import {
  CodeAnalysisWorkerThreadRunner,
  PgCodeResolutionCursorStore,
  ResolutionScheduler,
  ResolveCrossFileEdges,
  // Decision 16 (plan-workstream-d Phase 1/2) — the tenant-wide
  // cross-container candidate-index builder `ResolutionScheduler` now injects once per tenant
  // per tick, ahead of that tenant's per-container loop (see resolution-scheduler.ts's own
  // header comment).
  TenantCandidateIndexBuilder,
} from "@knowhow/indexing";

// --- reconciliation/ real imports (spec-reconciliation.md, decided/
// implemented). Same "own loop, own Postgres adapters" background-job shape
// as RAPTOR/community-detection just above: `PgReconciliationSource`/
// `PgConflictAdmin` are indexing/'s THIRD and FOURTH public ports
// (indexing/domain/ports.ts's own header comments), each consumed by a
// SEPARATE real consumer relationship per architecture rule 14 —
// `ReconciliationSource` only by `reconciliation/app` below, `ConflictAdmin`
// only by accounts/'s management-plane wrappers (d.13 below). `enrichment/`'s
// `ConflictJudge` arm has no separate import here: `LlmEnricher` (already
// imported above as the sole `@knowhow/enrichment` symbol this file
// constructs) implements `Enricher`/`QueryRewriter`/`PageSynthesizer`/
// `ConflictJudge` on one class — the SAME `enricher` instance from d.5 is
// reused as `ConflictJudge`, never a second `LlmEnricher` construction
// (spec-reconciliation.md "Composition root wiring": "the SAME single
// enrichment/ implementation instance every other arm is wired to, never a
// separate instantiation").
import { PgConflictAdmin, PgReconciliationSource } from "@knowhow/indexing";

// --- docs/plans/plan-improve-code-indexing.md Phase 2/3 real imports —
// indexing/'s FIFTH/SIXTH public ports (indexing/domain/ports.ts's own
// header comments): `PgEnrichmentLayerConfigStore` is the ONE Postgres
// adapter class implementing BOTH `EnrichmentLayerConfigResolver` (Phase 5's
// job to wire into the ingest pipeline — not yet consumed anywhere) and
// `EnrichmentLayerConfigAdmin` (this phase's own accounts/ management-plane
// wrapper). Same "own loop/adapter, no shared scheduler" wiring shape as
// PgConflictAdmin/PgReconciliationSource just above — constructed on the SAME
// (pools, tenantResolver) pair every other indexing/ Postgres adapter in this
// file already uses.
import { GetIndexingActivity, PgContainerIndexingPolicyStore, PgContainerProfileLookup, PgEnrichmentLayerConfigStore, PgHitSourceLookup, PgIndexingActivityReader, PgSourceCoverageReader, ProjectAwarePolicyResolver } from "@knowhow/indexing";
import { PROFILE_SOURCE, type ConventionRuleAdmin } from "@knowhow/conventions";
import { ReconciliationScheduler, ReconciliationSweep } from "@knowhow/reconciliation";

// --- Phase 3 real imports — connectors/runtime/ and the four connector
// plugins now export real ports/adapters (docs/plans/plan-phase-3.md
// "Cross-module wiring"). This stage wires the sync-state Postgres adapter +
// scheduler adapter, the connector registry, and RunDueSyncs/TriggerFullSync.
import { ConfluenceConnector, probeConfluenceContainer, staticConfluenceInstanceResolver } from "@knowhow/connectors-confluence";
import { ConfluenceDocumentPurger } from "./projects-runtime/confluence-document-purger.js";
import { createConfluenceGuard } from "./projects-runtime/guarded-fetch.js";
import { SlackConnector, probeSlackChannel, staticSlackInstanceResolver } from "@knowhow/connectors-slack";
import { SlackDocumentPurger } from "./projects-runtime/slack-document-purger.js";
import { GitHubConnector, probeGitHubRepository, staticGitHubInstanceResolver } from "@knowhow/connectors-github";
import { GitHubIssuesDocumentPurger } from "./projects-runtime/github-issues-document-purger.js";
import { CodeConnector, CodeGitRepoDiscovery, isValidGlobPattern, StaticCodeContainerResolver } from "@knowhow/connectors-code";
import { PgProjectStore, PgProjectTenantIds, type SourceDocumentPurger } from "@knowhow/projects";
import { DeleteDocument } from "@knowhow/indexing";
import { ParseCodeFilesOffLoop } from "@knowhow/indexing";
import { CodeDocumentPurger } from "./projects-runtime/code-document-purger.js";
import { PROJECT_CAPABLE_SOURCES, toProjectPolicyLookup } from "./projects-runtime/project-policy-wiring.js";
import { realpath } from "node:fs/promises";
import { createProjectCatalog } from "./projects-runtime/project-catalog.js";
import { createSourceCatalog } from "./sources-runtime/source-catalog.js";
import { composeProjectsRuntime } from "./projects-runtime/compose-projects-runtime.js";
import { createGithubMetrics, createProjectPolicyLookupFailureRecorder, createProjectsMetrics, createProjectsRuntimeMetrics } from "./projects-runtime/projects-runtime-metrics.js";
import { composeProjectsManagement } from "./projects-runtime/compose-projects-management.js";
import { NotionConnector } from "@knowhow/connectors-notion";
import {
  ClearConnectorQuarantine,
  ForgetContainerSyncState,
  DeliverManifestReconciliations,
  DeliverPushEvents,
  EnqueueManifestReconciliation,
  IngestPushEvent,
  IngestSourcedPushEvent,
  PARKED_PUSH_RETENTION_MS,
  PurgeParkedPushEvents,
  PushInboxStatusReader,
  InMemoryBackfillThrottle,
  IntervalScheduler,
  ListConnectorHealth,
  ListConnectorFailingDocuments,
  // ListDocumentStatus (additive, docs/plans/plan-manage-confluence-
  // index.md WP2/WP3) — reuses the SAME documentStatusStore instance
  // constructed below for sync-container.ts's own writes, mirroring
  // listConnectorHealth's reuse of syncStateStore immediately above.
  ListDocumentStatus,
  PgDocumentStatusStore,
  PgManifestReconciliationStore,
  PgPushInboxStore,
  InMemorySyncActivity,
  ListSyncActivity,
  PgSyncStateStore,
  RetryConnectorSync,
  RunDueSyncs,
  TriggerFullSync,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  StaticConnectorInstanceSource,
  type BackfillThrottle,
  type Connector,
  type ConnectorRegistry,
  type DocumentStatusStore,
  type SyncStateStore,
} from "@knowhow/connectors-runtime";

import {
  toCodeInstanceConfigs,
  toEnvContainerClaims,
  toNotionInstanceConfigs,
  requireSkipUnchangedForNotion,
  toConfluenceInstanceConfigs,
  toGitHubInstanceConfigs,
  toRuntimeInstanceConfigs,
  toSlackInstanceConfigs,
} from "./config/connectors.config.js";

// --- connectors/webhook/ real imports (plan-deliver-webhook-connector.md
// Phase 4 — Phases 1a/1b/2 of that same plan now export the real
// domain/app/adapters this stage wires: a SECOND IdentityResolver instance
// (WebhookTokenResolver, above, independent of d.2's apiKeyResolver — only
// the receiver below is constructed with it), connectors/webhook's own
// webhook_container Postgres adapter, its ReceiveWebhook request-path use
// case, and its adapters/http receiver factory — mirrors
// `@knowhow/accounts`'s `createAccountsServer(deps, options)` factory shape
// line for line (that module's own header comment).
import {
  createWebhookReceiverServer,
  GetWebhookContainerHealth,
  ListWebhookContainerHealth,
  PgWebhookContainerStore,
  ReceiveWebhook,
  RedeliverParkedEvents,
  TokenBucketRateLimiter,
  WebhookContainerAdminService,
  WebhookSigningSecretCipher,
  type WebhookReceiverDeps,
} from "@knowhow/connectors-webhook";

// --- Phase 4 real imports — search/ and mcp-server/ now export real
// domain/app/adapters (docs/plans/plan-phase-4.md "Cross-module wiring").
// This stage wires indexing/'s IndexQuery Postgres adapter into search/'s
// Search/GetRef/GetRelated use cases, then injects those into mcp-server/'s
// HTTP transport alongside the ApiKeyResolver constructed at d.2 above.
import {
  GetRef,
  GetRelated,
  QueryPlanner,
  RankingPolicy,
  readSearchSourceTypesFromEnv,
  RuleBasedClassifier,
  Search,
  InMemoryQueryActivity,
  type QueryActivityReader,
  Reflect as ReflectMemory,
  SynthesizeAnswer,
} from "@knowhow/search";

import { createRaptorJobVisibility } from "./jobs/raptor-job-visibility.js";
import { createMcpServer, toonEncoder, type ResponseFormat, type ResponseFormatOutcome } from "@knowhow/mcp-server";

// --- Phase 6 real imports — wiki/ now exports real domain/app/adapters
// (docs/plans/plan-phase-6.md "Cross-module wiring"). `Search` is aliased
// to `WikiSearch` to avoid colliding with search/'s own `Search` class
// (already imported above) — wiki/app's `Search` is a DIFFERENT, wiki-owned
// class (a thin pass-through wrapping the SAME search/app `Search` instance,
// see below), not a re-export of search/'s.
import {
  Answer as WikiAnswer,
  ConfluenceExportConfigAdminService,
  ConfluenceExportScheduler,
  ConfluenceWriteClient,
  createWikiServer,
  DEFAULT_ANSWER_RATE_LIMIT_CAPACITY as WIKI_DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
  DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND as WIKI_DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  DEFAULT_RATE_LIMIT_CAPACITY as WIKI_DEFAULT_RATE_LIMIT_CAPACITY,
  DEFAULT_RATE_LIMIT_REFILL_PER_SECOND as WIKI_DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
  GetPage as WikiGetPage,
  GetStructureTree as WikiGetStructureTree,
  isAllowedConfluenceBaseUrlInProduction,
  PgConfluenceExportConfigStore,
  PgConfluenceExportPageMapStore,
  PgStructureStore,
  RunConfluenceExport,
  Search as WikiSearch,
  TokenBucketRateLimiter as WikiTokenBucketRateLimiter,
  WikiConfluenceExportCredentialCipher,
  type CreateConfluenceWriteClient,
  type WikiContent,
  type WikiServerDeps,
} from "@knowhow/wiki";

// --- The agent-skill download server (bootstrap/, not a @knowhow/* package).
import { createSkillsServer } from "./bootstrap/skills-server.js";

// --- Shared reranker decorator-stack wiring (code-review finding, fixed
// 2026-08-13) — lives in bootstrap/ so main.ts and wiki-admin-cli.ts build
// the exact same Reranker instead of each hand-rolling the same three-class
// stack; see the helper's own docstring.
import { buildReranker, warmupReranker } from "./bootstrap/reranker.js";

// --- WP10 real imports (docs/plans/plan-management-plane.md "Composition-
// root wiring + build pipeline") — accounts/ now exports a real HTTP
// transport (`createAccountsServer`) alongside its fifteen app/ use cases
// and their adapters/crypto + adapters/postgres implementations; this stage
// wires the SAME adapter set apps/server/src/__tests__/
// accounts-management.integration.test.ts already wires (Pg repositories on
// the shared default pool, HashWasmPasswordHasher, CryptoSecureTokenGenerator,
// SYSTEM_CLOCK, LoggingEmailSender), plus identity/'s ApiKeyIssuer/Lister/
// Revoker Postgres adapters for the three account-scoped API-key use cases.
// `SYSTEM_CLOCK` is aliased to `ACCOUNTS_SYSTEM_CLOCK` to avoid colliding
// with connectors-runtime/'s own same-named export (already imported above,
// Phase 3) — two DIFFERENT singleton `Clock` implementations, one per
// module, never shared across a module boundary (architecture rule 5).
import {
  AcceptInvitation,
  CompleteSsoLogin,
  ConfigureSso,
  DisableSso,
  GetSsoConfig,
  guardSso,
  guardAuditAdmin,
  PluginAuditEmitter,
  countSsoUnavailable,
  type SsoRoute,
  ResolveLoginMethod,
  UpdateSsoConfig,
  NOOP_SSO,
  SyncDirectoryGroups,
  ChangeRole,
  ClearAccountConnectorQuarantine,
  CreateAccountWebhookContainer,
  // docs/plans/plan-complete-wiki.md Phase 4 gap-fix — accounts/app's three
  // thin authorize-then-delegate wrappers around wiki/'s
  // ConfluenceExportConfigAdmin port, wired ONLY inside main()'s own
  // `if (wikiConfig.confluenceExport.enabled && ...)` sub-gate above (same
  // reasoning: administering the
  // export config needs the same encryption key RunConfluenceExport does).
  CreateWikiConfluenceExportConfig,
  CryptoSecureTokenGenerator,
  DisableAccountWebhookContainer,
  DisableWikiConfluenceExportConfig,
  DismissConflict,
  ExportLlmUsageCsv,
  GetAccountWebhookContainerHealth,
  // docs/specs/spec-manage-confluence-index.md Decision 3 (docs/plans/
  // plan-manage-confluence-index.md WP3) — the thin, two-port-composing
  // wrapper over connectors/runtime's ListDocumentStatus and indexing/'s
  // GetDocumentSummaries, mirroring GetConnectorHealth/GetWebhookHealth
  // immediately below.
  GetConfluencePageReport,
  GetActivity,
  GetConnectorHealth,
  GetConnectorFailingDocuments,
  // docs/plans/plan-improve-code-indexing.md Phase 3 — thin authorize-then-
  // delegate wrappers around indexing/'s EnrichmentLayerConfigAdmin port,
  // mirroring GetConnectorHealth/GetWebhookHealth immediately above.
  GetEnrichmentLayerConfig,
  GetIndexingPolicies,
  GetTenantIndexingDefault,
  SetContainerIndexingPolicy,
  ListAccountConventionRules,
  DecideAccountConventionRule,
  BulkApproveAccountConventionRules,
  SetTenantIndexingDefault,
  DeleteContainerIndexingPolicy,
  GetLlmTotalCost,
  GetLlmUsageSummary,
  GetWebhookHealth,
  HashWasmPasswordHasher,
  CreateInviteLink,
  GetInviteLinkStatus,
  InviteMember,
  JoinViaInviteLink,
  PreviewInviteLink,
  RevokeInviteLink,
  IssueAccountApiKey,
  IssueAgentKey,
  IssueWebhookToken,
  ListAccountApiKeys,
  ListAgentKeys,
  ListConflicts,
  ListLlmUsageEntries,
  ListMembers,
  ListWebhookTokens,
  Login,
  LoggingEmailSender,
  Logout,
  PgInvitationRepository,
  PgGroupRepository,
  ListMemberGroupIds,
  ListMemberGroups,
  ExistingGroupIds,
  PgInviteLinkRepository,
  AddGroupMember,
  CreateGroup,
  DeleteGroup,
  ListGroupMembers,
  ListGroups,
  RemoveGroupMember,
  RenameGroup,
  PgPasswordResetRepository,
  PgSessionStore,
  PgUserRepository,
  RedeliverAccountParkedEvents,
  GetInstallStatus,
  RegisterAccount,
  // docs/plans/plan-oidc-machine-credentials.md Phase 3 — thin authorize-
  // then-delegate wrappers around identity/'s OAuthClientRegistrar/Lister/
  // Revoker ports, mirroring the ApiKey trio above.
  RegisterAccountOAuthClient,
  ListAccountOAuthClients,
  RevokeAccountOAuthClient,
  RemoveMember,
  DeleteAgentNoteByRef,
  type AgentNoteDeleter,
  type MemberNotePurger,
  RequestPasswordReset,
  ResetPassword,
  ResolveSession,
  RetryAccountConnectorSync,
  RevertResolution,
  RevokeAccountApiKey,
  RevokeInvitation,
  RevokeAgentKey,
  RevokeAllAgentKeysForUser,
  RevokeWebhookToken,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
  UpdateAccountWebhookContainer,
  MemberNotePurgeIncompleteError,
  UpdateEnrichmentLayerConfig,
  UpdateWikiConfluenceExportConfig,
  createAccountsServer,
  AUDIT_EMIT_BUDGET_MS,
  AUDIT_MAX_IN_FLIGHT,
  type AccountsServerDeps,
} from "@knowhow/accounts";

// --- packages/admin's static-file server (docs/adr/0005) — same
// bootstrap/-not-a-package-barrel shape as the skills server
// above, for the same reason: packages/admin has no backend-importable code
// (see that file's own header comment).
import { createAdminServer } from "./bootstrap/admin-server.js";

// --- b. Tenant pool map. Real `pg.Pool` type (not `Record<string, unknown>`)
// so the 'default' entry is genuinely usable by the migration runner today;
// per-tenant routing (`spec-tenancy.md` decision 3's `db_target` escape
// hatch) is designed-for but not exercised at MVP (plan-phase-1.md seam
// issue #2) — until a second instance is provisioned this map holds only the
// one required key. `pg.Pool` is lazy (no socket opens until first query), so
// declaring this does not itself open a connection.
type TenantPoolMap = { default: Pool } & Record<string, Pool>;

export function buildTenantPoolMap(): TenantPoolMap {
  const tenancyConfig = loadTenancyConfig();
  return {
    // tenancy/'s own fixed default-pool connection (spec-tenancy.md decision
    // 3) — identity/ also pins its credential-store lookups to this same
    // default pool (see the identity wiring below), never a per-tenant one.
    //
    // docs/plans/plan-management-plane.md §2 D8 ("Fail closed on Postgres
    // down OR slow: bounded 503, never a hang") + WP1: this pool is SHARED
    // with migrations, mcp-server, wiki, and indexing jobs, so 30s is chosen
    // conservatively — if the full integration suite (`just
    // test-integration`) ever shows a legitimate default-pool statement
    // exceeding 30s, raise the value here rather than removing the timeout.
    default: new Pool({
      connectionString: tenancyConfig.defaultDbUrl,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
      query_timeout: 30_000,
    }),
  };
}

/**
 * Selects and constructs the `RawChatModel` adapter `LLM_PROVIDER` names
 * (spec-indexing.md "LLM provider abstraction"; plan-phase-1.md "3.
 * llm-provider/"). This function returns the INTERNAL `RawChatModel` seam —
 * callers of this function must always wrap the result in
 * `InstrumentedChatModel` before handing it to `enrichment/` (see `main()`
 * below); nothing may inject this return value directly.
 *
 * Each branch fails loudly (a clear thrown error naming the missing env var)
 * rather than silently guessing a region/project/model id for the two
 * production providers — the same "never silently default and pretend it
 * works" discipline `bootstrap/otel.ts` already applies to the collector
 * endpoint. `lm-studio` (the dev-loop default) is the one branch with a
 * built-in fallback: a missing `LLM_BASE_URL`/`LLM_MODEL` in local dev should
 * not block boot, since the worst case is a failed request at first actual
 * generation call, not a crashed composition root.
 */
const DEFAULT_LM_STUDIO_BASE_URL = "http://localhost:1234/v1";
const DEFAULT_LM_STUDIO_MODEL = "local-model";

/** mcp-server/'s HTTP transport default port when `MCP_SERVER_PORT` is
 * unset. Kept inside the 3600-3700 block reserved for this app's own ports
 * (docs/specs/spec-modules.md "HTTP surface topology") so a machine running
 * several projects at once doesn't collide with other apps' defaults. */
const DEFAULT_MCP_SERVER_PORT = 3600;

/** wiki/'s HTTP transport default port when `WIKI_HTTP_PORT` is unset — its
 * own dedicated server (createWikiServer), never mounted on mcp-server/'s. */
const DEFAULT_WIKI_HTTP_PORT = 3610;

/** The agent-skill download server's default port when `SKILLS_HTTP_PORT` is
 * unset. */
const DEFAULT_SKILLS_HTTP_PORT = 3620;

/** accounts/'s HTTP transport default port when `ACCOUNTS_HTTP_PORT` is
 * unset — its own dedicated server (createAccountsServer), following the
 * 3600/3610/3620 pattern above (docs/plans/plan-management-plane.md WP10). */
const DEFAULT_ACCOUNTS_HTTP_PORT = 3630;

/** packages/admin's static-file server default port when `ADMIN_HTTP_PORT`
 * is unset — its own dedicated server (createAdminServer,
 * bootstrap/admin-server.ts), following the 3600/3610/3620/3630 pattern
 * above (docs/plans/plan-management-plane.md WP10). */
const DEFAULT_ADMIN_HTTP_PORT = 3640;

/** connectors/webhook/'s HTTP transport default port when
 * `CONNECTORS_WEBHOOK_HTTP_PORT` is unset — its own dedicated server
 * (createWebhookReceiverServer), following the
 * 3600/3610/3620/3630/3640 pattern above (spec-modules.md "HTTP surface
 * topology": one dedicated listener per transport-owning surface, never a
 * sub-path mount). */
const DEFAULT_CONNECTORS_WEBHOOK_HTTP_PORT = 3650;

function buildBedrockModel(config: LlmProviderConfig): RawChatModel {
  if (!config.bedrock.region) {
    throw new Error("BEDROCK_REGION is required when LLM_PROVIDER=bedrock");
  }
  // config.bedrock.modelId always defined here — loadLlmProviderConfig
  // falls back to the Claude Sonnet-class default (spec-indexing.md
  // "Open decisions") when BEDROCK_MODEL_ID is unset.
  return new BedrockChatModel({ region: config.bedrock.region, modelId: config.bedrock.modelId! });
}

function buildVertexModel(config: LlmProviderConfig): RawChatModel {
  const { projectId, location, modelId } = config.vertex;
  if (!projectId || !location || !modelId) {
    throw new Error(
      "VERTEX_PROJECT_ID, VERTEX_LOCATION, and VERTEX_MODEL_ID are all required when LLM_PROVIDER=vertex",
    );
  }
  return new VertexChatModel({ projectId, location, modelId });
}

// docs/plans/plan-feihoa-indexing-provider.md Phase 4; ADR 0008. Works for
// either selector (LLM_PROVIDER or INDEXING_LLM_PROVIDER): it only reads
// `config.feihoa.*`, never `config.provider`.
function buildFeihoaModel(config: LlmProviderConfig, meter?: Meter): RawChatModel {
  if (!config.feihoa.apiKey) {
    throw new Error("FEIHOA_API_KEY is required when LLM_PROVIDER=feihoa or INDEXING_LLM_PROVIDER=feihoa");
  }
  return new FeihoaChatModel(
    {
      apiKey: config.feihoa.apiKey,
      baseUrl: config.feihoa.baseUrl,
      model: config.feihoa.model,
      maxQueueWaitMs: config.feihoa.maxQueueWaitMs,
      requestTimeoutMs: config.feihoa.requestTimeoutMs,
      chunkGapTimeoutMs: config.feihoa.chunkGapTimeoutMs,
      maxConcurrency: config.feihoa.maxConcurrency,
    },
    undefined,
    undefined,
    meter,
  );
}

function buildLmStudioModel(config: LlmProviderConfig): RawChatModel {
  return new LmStudioChatModel({
    baseUrl: config.lmStudio.baseUrl ?? DEFAULT_LM_STUDIO_BASE_URL,
    model: config.lmStudio.model ?? DEFAULT_LM_STUDIO_MODEL,
    timeoutMs: config.lmStudio.timeoutMs,
    maxConcurrency: config.lmStudio.maxConcurrency,
  });
}

export function selectRawChatModel(config: LlmProviderConfig, meter?: Meter): RawChatModel {
  const provider = config.provider ?? "lm-studio";
  if (provider === "bedrock") return buildBedrockModel(config);
  if (provider === "vertex") return buildVertexModel(config);
  if (provider === "feihoa") return buildFeihoaModel(config, meter);
  return buildLmStudioModel(config);
}

interface AccountsHttpWiringDeps {
  accountsConfig: ReturnType<typeof loadAccountsConfig>;
  /** The loaded SSO plugin's ports already wrapped fail-closed, or the no-op pair when none is installed. */
  sso: { login: SsoLoginPort; admin: SsoAdminPort; available: boolean; redirectBaseUrl: string | null; /** G5: the plugin's optional directory port, or undefined. */ directory?: GroupDirectoryPort; /** The plugin's optional audit facet, or undefined (then nothing is recorded and the audit routes 404). */ audit?: AuditPlugin };
  clearConnectorQuarantine: ClearConnectorQuarantine;
  conflictAdmin: PgConflictAdmin;
  /** docs/specs/spec-activity.md — undefined when ACTIVITY_ENABLED=false (route 404s). */
  activity: { listSyncActivity: ListSyncActivity; queryActivity: QueryActivityReader; getIndexingActivity: GetIndexingActivity } | undefined;
  createWikiConfluenceExportConfigForHttp: CreateWikiConfluenceExportConfig | undefined;
  disableWikiConfluenceExportConfigForHttp: DisableWikiConfluenceExportConfig | undefined;
  documentStatusStore: DocumentStatusStore;
  documentStore: DocumentStore;
  enrichmentLayerConfigAdmin: PgEnrichmentLayerConfigStore;
  containerIndexingPolicyAdmin: PgContainerIndexingPolicyStore;
  getTotalCost: GetTotalCost;
  getUsageSummary: GetUsageSummary;
  getWebhookContainerHealth: GetWebhookContainerHealth;
  identityConfig: ReturnType<typeof loadIdentityConfig>;
  identityMeter: Meter;
  listUsageEntries: ListUsageEntries;
  oauthClientStore: PgOAuthClientStore;
  oauthTokenVerifier: JwksOAuthTokenVerifier;
  pools: TenantPoolMap;
  pushInboxStore: PgPushInboxStore;
  redeliverParkedEvents: RedeliverParkedEvents;
  retryConnectorSync: RetryConnectorSync;
  syncStateStore: SyncStateStore;
  tenantResolver: TenantResolver;
  updateWikiConfluenceExportConfigForHttp: UpdateWikiConfluenceExportConfig | undefined;
  webhookContainerAdmin: WebhookContainerAdminService;
  webhookContainerStore: PgWebhookContainerStore;
  agentKeyIssuer: PgAgentKeyIssuer;
  agentKeyLister: PgAgentKeyLister;
  agentKeyRevoker: PgAgentKeyRevoker;
  agentNotesEnabled: boolean;
  /** plan-memory-groups.md G1: the group routes are always wired; the per-member cap is MEMORY_MAX_GROUPS_PER_MEMBER. Member removal always drops memberships. */
  groups: { maxGroupsPerMember: number };
  /** plan-agent-memory.md Phase 4: per-tenant costing settings routes and admin screen; always composed. */
  memoryCosting?: NonNullable<ReturnType<typeof composeMemoryCosting>>["http"];
  /** spec-shared-memory.md R15/D6: undefined unless AGENT_NOTES_ENABLED. Plain ports adapted from agent-notes at the composition root. */
  agentNotesAdmin?: { purgeMemberNotes: MemberNotePurger; deleter: AgentNoteDeleter };
  webhookTokenIssuer: PgWebhookTokenIssuer;
  webhookTokenLister: PgWebhookTokenLister;
  webhookTokenRevoker: PgWebhookTokenRevoker;
  wikiConfig: ReturnType<typeof loadWikiConfig>;
  /** plan-project-onboarding.md Phase 5 — undefined (routes 404) unless PROJECTS_ENABLED. */
  projectsManagement: AccountsServerDeps["projects"];
  /** docs/plans/plan-conventions-sourced-rules.md Phase 3 - null (routes 404) unless CONVENTIONS_RULES_ENABLED. */
  conventionRuleAdmin: ConventionRuleAdmin | null;
  wikiStructureStore: PgStructureStore;
}

// d.13 — accounts/'s HTTP transport (docs/plans/plan-management-plane.md
// WP10). Unlike every wiring step above, this one (and d.14 below) is
// wrapped in its own try/catch that LOGS AND SKIPS rather than throwing —
// a broken new surface must not take down the already-bound mcp/wiki/
// skills listeners above. Gated on `accountsConfig.transportEnabled`
// (D9 kill switch, default true). Extracted out of `main()`'s own body
// (SonarQube S3776) — takes every already-constructed dependency it needs
// as one bundled `deps` object rather than as positional parameters
// (S107), never a second construction of any of them.
/** plan-memory-groups.md G1: the group use cases over the one repository, with closed-enum counters and ids-only audit lines. */
function composeGroupHandlers(groups: PgGroupRepository, maxGroupsPerMember: number, instruments: ReturnType<typeof createGroupInstruments>): NonNullable<AccountsServerDeps["groups"]> {
  // eslint-disable-next-line no-console
  const deps = { groups, maxGroupsPerMember, changed: instruments.changed, auditLog: (event: string, fields: Record<string, unknown>) => { console.info(event, fields); } };
  return {
    metrics: instruments,
    listGroups: new ListGroups(deps),
    createGroup: new CreateGroup(deps),
    renameGroup: new RenameGroup(deps),
    deleteGroup: new DeleteGroup(deps),
    listGroupMembers: new ListGroupMembers(deps),
    addGroupMember: new AddGroupMember(deps),
    removeGroupMember: new RemoveGroupMember(deps),
  };
}

async function wireAccountsHttpTransport(deps: AccountsHttpWiringDeps): Promise<void> {
  if (!deps.accountsConfig.transportEnabled) {
    return;
  }
  try {
    if (!deps.accountsConfig.publicSignupEnabled) {
      // eslint-disable-next-line no-console
      console.warn("accounts: ACCOUNTS_PUBLIC_SIGNUP_ENABLED=false — POST /api/accounts/register will answer 404");
    }

    // The SAME adapter set apps/server/src/__tests__/
    // accounts-management.integration.test.ts already wires — Pg
    // repositories pinned to the SAME default pool every other
    // identity-adjacent adapter in this file uses (architecture rule 5;
    // accounts/ resolution must work before a tenant context exists, same
    // reasoning as d.2's identity/ wiring above), never a per-tenant one.
    const accountsTenantProvisioner: TenantProvisioner = new PgTenantProvisioner(deps.pools.default, deps.pools.default);
    const accountsUserRepository = new PgUserRepository(deps.pools.default, deps.pools.default);
    const accountsInvitationRepository = new PgInvitationRepository(deps.pools.default, deps.pools.default);
    const accountsInviteLinkRepository = new PgInviteLinkRepository(deps.pools.default, deps.pools.default);
    const accountsSessionStore = new PgSessionStore(deps.pools.default, deps.pools.default);
    const accountsPasswordResetRepository = new PgPasswordResetRepository(deps.pools.default, deps.pools.default);

    const accountsPasswordHasher = new HashWasmPasswordHasher();
    const accountsSecureTokenGenerator = new CryptoSecureTokenGenerator();
    const accountsEmailSender = new LoggingEmailSender();

    // identity/'s ApiKeyIssuer/Lister/Revoker Postgres adapters, pinned to
    // the SAME default pool as d.2's own PgApiKeyStore above —
    // accounts/app's IssueAccountApiKey/ListAccountApiKeys/
    // RevokeAccountApiKey use cases are thin authorize-then-delegate
    // wrappers around these (spec-accounts.md amendment 2).
    const accountsApiKeyIssuer = new PgApiKeyIssuer(deps.pools.default);
    const accountsApiKeyLister = new PgApiKeyLister(deps.pools.default);
    const accountsApiKeyRevoker = new PgApiKeyRevoker(deps.pools.default);

    // docs/plans/plan-oidc-machine-credentials.md Phase 3 —
    // registration-side counterpart to d.2c's resolve-side
    // `oauthResolutionFailures`, same `deps.identityMeter` instance. The
    // registrar reuses the SAME `deps.oauthTokenVerifier` (d.2c,
    // `JwksOAuthTokenVerifier`) already constructed for `OAuthResolver`
    // above — one process-wide JWKS cache per issuer, not a second one for
    // registration — satisfying both `OAuthIssuerDiscoverer` and
    // `OAuthTokenVerifier` (identity/'s own "one class, two interfaces"
    // shape). It also reuses d.2c's `deps.oauthClientStore` directly (code-review
    // finding: a second `PgOAuthClientStore` instance here was pure
    // duplication — both `OAuthClientStore` and `OAuthClientWriter` are
    // stateless, pool-only wrappers with no per-call-site configuration to
    // diverge, so a second constructor call bought nothing and only
    // doubled the surface any future constructor parameter would need to
    // stay in sync across).
    const oauthRegistrationOutcomes = deps.identityMeter.createCounter("identity_oauth_registration_total", {
      description: "OAuth machine-credential registration attempts, by outcome",
    });
    const accountsOAuthClientRegistrar = new RegisterOAuthClient(deps.oauthTokenVerifier, deps.oauthTokenVerifier, deps.oauthClientStore, oauthRegistrationOutcomes);
    const accountsOAuthClientLister = new PgOAuthClientLister(deps.pools.default);
    const accountsOAuthClientRevoker = new PgOAuthClientRevoker(deps.pools.default);

    // docs/plans/plan-fix-wiki-ingress-provision.md Phase 2 — identity/'s
    // WikiIngressIssuer, pinned to deps.pools.default (identity.* tables are
    // pinned to the default pool per that migration's own header comment,
    // matching accountsTenantProvisioner and every other identity/-backed
    // construction in this file).
    const wikiIngressIssuer = new PgWikiIngressIssuer(deps.pools.default);

    // Same plan — RegisterAccount's new STEP 5 failure counter, mirroring
    // licensing_tenant_state_missing_total's shape (d.15 below). The
    // callback only increments the counter; register-account.ts's own
    // .catch() already does the console.error, so re-logging here would
    // double-log the same failure.
    const accountsWikiProvisioningFailureCounter = metrics
      .getMeter("@knowhow/accounts")
      .createCounter("accounts_wiki_provisioning_failure_total", {
        description: "RegisterAccount STEP 5 wiki-provisioning failures, by step",
      });

    const registerAccount = new RegisterAccount({
      tenantProvisioner: accountsTenantProvisioner,
      userRepository: accountsUserRepository,
      passwordHasher: accountsPasswordHasher,
      clock: ACCOUNTS_SYSTEM_CLOCK,
      // docs/plans/plan-fix-wiki-ingress-provision.md Phase 2 — STEP 5's
      // two fire-and-forget wiki-provisioning ports, reusing the SAME
      // deps.wikiStructureStore instance constructed at d.11 above (one
      // instance per pool, not per consumer).
      wikiIngressIssuer,
      wikiTenantConfigWriter: deps.wikiStructureStore,
      onWikiProvisioningFailure: (tenantId, step) => {
        accountsWikiProvisioningFailureCounter.add(1, { step });
      },
    });

    // docs/specs/spec-connector-health.md Decision 1/2 — ListConnectorHealth
    // reuses d.8's SAME `deps.syncStateStore` instance (constructed once, above,
    // for the scheduler's own use) rather than a second PgSyncStateStore —
    // no reason to duplicate the adapter just because a second consumer
    // exists. GetConnectorHealth is the thin authorize-then-delegate
    // wrapper, mirroring getLicenseStatus immediately above.
    const listConnectorHealth = new ListConnectorHealth({ syncStateStore: deps.syncStateStore });
    const getConnectorHealth = new GetConnectorHealth({ listConnectorHealth });
    // docs/specs/spec-connector-health.md diagnostic amendment — reuses the SAME `deps.documentStatusStore`.
    const getConnectorFailingDocuments = new GetConnectorFailingDocuments({
      listConnectorFailingDocuments: new ListConnectorFailingDocuments({ documentStatusStore: deps.documentStatusStore }),
    });
    // docs/specs/spec-activity.md — the "what is happening now" read model;
    // left undefined when ACTIVITY_ENABLED=false so the route answers 404.
    const getActivity = deps.activity ? new GetActivity({ ...deps.activity, getUsageSummary: deps.getUsageSummary, clock: ACCOUNTS_SYSTEM_CLOCK }) : undefined;

    // docs/specs/spec-manage-confluence-index.md Decision 3 (plan-manage-
    // confluence-index.md WP3) — ListDocumentStatus reuses d.8's SAME
    // `deps.documentStatusStore` instance (constructed above, for sync-
    // container.ts's own per-document writes) rather than a second
    // PgDocumentStatusStore, mirroring listConnectorHealth's own
    // deps.syncStateStore reuse immediately above. GetDocumentSummaries reuses
    // the SAME `deps.documentStore`/`deps.tenantResolver` instances indexing/'s own
    // DocumentIngestService is built from. GetConfluencePageReport
    // composes both, mirroring getConnectorHealth/getWebhookHealth's own
    // thin authorize-then-delegate shape, but over two ports instead of
    // one (accounts/'s own doc comment on that class).
    const listDocumentStatus = new ListDocumentStatus({ documentStatusStore: deps.documentStatusStore });
    const getDocumentSummaries = new GetDocumentSummaries({ tenantResolver: deps.tenantResolver, documentStore: deps.documentStore });
    const getConfluencePageReport = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    // docs/specs/spec-connector-health.md Decision 1/2 (plan-deliver-
    // connector-health.md WP3) — ListWebhookContainerHealth reuses d.8b's
    // SAME `deps.webhookContainerStore`/`deps.pushInboxStore` instances (constructed
    // above, for the receiver/drain-loop's own use) rather than second
    // adapters — no reason to duplicate them just because a second
    // consumer exists. GetWebhookHealth is the thin authorize-then-delegate
    // wrapper, mirroring getConnectorHealth immediately above.
    const listWebhookContainerHealth = new ListWebhookContainerHealth({ webhookContainerStore: deps.webhookContainerStore, pushInboxStore: deps.pushInboxStore });
    const getWebhookHealth = new GetWebhookHealth({ listWebhookContainerHealth });

    // docs/plans/plan-improve-code-indexing.md Phase 3 — thin authorize-
    // then-delegate wrappers around d.9c's SAME `deps.enrichmentLayerConfigAdmin`
    // instance (constructed above, alongside conflictAdmin), mirroring
    // getConnectorHealth/getWebhookHealth immediately above line for line.
    const getEnrichmentLayerConfig = new GetEnrichmentLayerConfig({ enrichmentLayerConfigAdmin: deps.enrichmentLayerConfigAdmin });
    const updateEnrichmentLayerConfig = new UpdateEnrichmentLayerConfig({ enrichmentLayerConfigAdmin: deps.enrichmentLayerConfigAdmin });

    // docs/plans/plan-container-indexing-policy.md Phase 4 — the admin face of the SAME
    // PgContainerIndexingPolicyStore instance the ingest path resolves through.
    const policyAdmin = deps.containerIndexingPolicyAdmin;
    const indexingPolicy = {
      getIndexingPolicies: new GetIndexingPolicies({ admin: policyAdmin }),
      setContainerIndexingPolicy: new SetContainerIndexingPolicy({ admin: policyAdmin }),
      deleteContainerIndexingPolicy: new DeleteContainerIndexingPolicy({ admin: policyAdmin }),
      getTenantIndexingDefault: new GetTenantIndexingDefault({ admin: policyAdmin }),
      setTenantIndexingDefault: new SetTenantIndexingDefault({ admin: policyAdmin }),
    };

    // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-
    // connector-health.md WP5) — thin authorize-then-delegate wrappers
    // around the two connectors/runtime use cases constructed at d.8
    // above, mirroring getConnectorHealth/getWebhookHealth immediately
    // above line for line.
    const retryAccountConnectorSync = new RetryAccountConnectorSync({ retryConnectorSync: deps.retryConnectorSync });
    const clearAccountConnectorQuarantine = new ClearAccountConnectorQuarantine({ clearConnectorQuarantine: deps.clearConnectorQuarantine });

    // docs/specs/spec-connector-health.md Decision 2/3 (plan-deliver-
    // connector-health.md WP6) — thin authorize-then-delegate wrapper
    // around d.8b's `deps.redeliverParkedEvents` instance, mirroring
    // retryAccountConnectorSync/clearAccountConnectorQuarantine
    // immediately above line for line.
    const redeliverAccountParkedEvents = new RedeliverAccountParkedEvents({ redeliverParkedEvents: deps.redeliverParkedEvents });

    // docs/specs/spec-llm-usage-dashboard.md Decision 2 (plan-llm-usage-
    // dashboard.md WP2) — four thin authorize-then-delegate wrappers
    // around d.3's deps.getUsageSummary/deps.getTotalCost/deps.listUsageEntries instances
    // (llm-usage/app), mirroring getConnectorHealth/getWebhookHealth above
    // line for line. `exportLlmUsageCsv` wraps `listLlmUsageEntries`
    // itself (code-review finding — it used to wrap the raw
    // `deps.listUsageEntries` llm-usage/app instance directly, bypassing
    // accounts/app's own authorized wrapper a second, independent way),
    // not a fifth llm-usage/app use case — only its own internal
    // cursor-following + CSV formatting is new.
    const getLlmUsageSummary = new GetLlmUsageSummary({ getUsageSummary: deps.getUsageSummary });
    const getLlmTotalCost = new GetLlmTotalCost({ getTotalCost: deps.getTotalCost });
    const listLlmUsageEntries = new ListLlmUsageEntries({ listUsageEntries: deps.listUsageEntries });
    const exportLlmUsageCsv = new ExportLlmUsageCsv({ listLlmUsageEntries });
    const logout = new Logout({ sessionStore: accountsSessionStore });
    const resolveSession = new ResolveSession({ sessionStore: accountsSessionStore, clock: ACCOUNTS_SYSTEM_CLOCK });
    const inviteMember = new InviteMember({
      invitationRepository: accountsInvitationRepository,
      secureTokenGenerator: accountsSecureTokenGenerator,
      clock: ACCOUNTS_SYSTEM_CLOCK,
      invitationTtlMs: deps.accountsConfig.invitationTtlMs,
      emailSender: accountsEmailSender,
    });
    const listMembers = new ListMembers({ userRepository: accountsUserRepository });
    const changeRole = new ChangeRole({ userRepository: accountsUserRepository });
    // plan-agent-notes.md Phase 2 — agent-key management wrappers (inert until Phase 3
    // wires the notes endpoint: nothing resolves an agent_note_key yet).
    const issueAgentKey = new IssueAgentKey({ agentKeyIssuer: deps.agentKeyIssuer, agentKeyRevoker: deps.agentKeyRevoker, userRepository: accountsUserRepository, issuedCounter: createAgentKeyIssuedCounter(metrics.getMeter("@knowhow/accounts")) });
    const listAgentKeys = new ListAgentKeys({ agentKeyLister: deps.agentKeyLister });
    const agentKeyRevokedCounter = createAgentKeyRevokedCounter(metrics.getMeter("@knowhow/accounts"));
    const revokeAgentKey = new RevokeAgentKey({ agentKeyRevoker: deps.agentKeyRevoker, agentKeyLister: deps.agentKeyLister, revoked: agentKeyRevokedCounter });
    const revokeAllAgentKeysForUser = new RevokeAllAgentKeysForUser({ agentKeyUserRevoker: deps.agentKeyRevoker, revoked: agentKeyRevokedCounter });
    const accountsMemberCounters = createAccountsMemberCounters(metrics.getMeter("@knowhow/accounts"));
    const accountsGroupRepository = new PgGroupRepository(deps.pools.default);
    const groupInstruments = createGroupInstruments(metrics.getMeter("@knowhow/accounts"));
    // G5: pulled after a successful SSO sign-in; absent when the plugin has no directory port (then nothing is ever synced).
    const directorySync = deps.sso.directory
      ? new SyncDirectoryGroups({
          directory: deps.sso.directory,
          groups: accountsGroupRepository,
          userRepository: accountsUserRepository,
          maxGroupsPerMember: deps.groups.maxGroupsPerMember,
          outcome: createGroupDirectoryInstruments(metrics.getMeter("@knowhow/accounts")).outcome,
          changed: (op) => { groupInstruments.changed(op, "directory"); },
          // eslint-disable-next-line no-console
          warn: (message, fields) => { console.warn(message, fields); },
        })
      : undefined;
    const removeMember = new RemoveMember({
      userRepository: accountsUserRepository,
      groupMemberships: accountsGroupRepository,
      sessionStore: accountsSessionStore,
      revokeAgentKeys: revokeAllAgentKeysForUser,
      ...(deps.agentNotesAdmin && { purgeMemberNotes: deps.agentNotesAdmin.purgeMemberNotes, memberNotePurgeFailures: accountsMemberCounters.notePurgeFailures }),
      agentKeyRevokeAllFailures: accountsMemberCounters.keyRevokeAllFailures,
      memberRemoved: accountsMemberCounters.memberRemoved,
    });
    const revokeInvitation = new RevokeInvitation({ invitationRepository: accountsInvitationRepository });
    const requestPasswordReset = new RequestPasswordReset({
      userRepository: accountsUserRepository,
      passwordResetRepository: accountsPasswordResetRepository,
      secureTokenGenerator: accountsSecureTokenGenerator,
      clock: ACCOUNTS_SYSTEM_CLOCK,
      passwordResetTtlMs: deps.accountsConfig.passwordResetTtlMs,
      emailSender: accountsEmailSender,
    });
    const resetPassword = new ResetPassword({
      passwordResetRepository: accountsPasswordResetRepository,
      userRepository: accountsUserRepository,
      passwordHasher: accountsPasswordHasher,
      sessionStore: accountsSessionStore,
      clock: ACCOUNTS_SYSTEM_CLOCK,
    });
    const issueAccountApiKey = new IssueAccountApiKey({
      apiKeyIssuer: accountsApiKeyIssuer,
      defaultScopesIssued: createCredentialDefaultScopesIssued(deps.identityMeter),
    });
    const listAccountApiKeys = new ListAccountApiKeys({ apiKeyLister: accountsApiKeyLister });
    const revokeAccountApiKey = new RevokeAccountApiKey({ apiKeyRevoker: accountsApiKeyRevoker });

    // docs/plans/plan-oidc-machine-credentials.md Phase 3 — thin
    // authorize-then-delegate wrappers around the three registrar/lister/
    // revoker instances constructed above, mirroring the ApiKey trio
    // immediately above line for line.
    const registerAccountOAuthClient = new RegisterAccountOAuthClient({ oauthClientRegistrar: accountsOAuthClientRegistrar });
    const listAccountOAuthClients = new ListAccountOAuthClients({ oauthClientLister: accountsOAuthClientLister });
    const revokeAccountOAuthClient = new RevokeAccountOAuthClient({ oauthClientRevoker: accountsOAuthClientRevoker });

    // spec-webhook-connector.md's amendment to spec-accounts.md — six thin
    // wrappers (no authorization/validation logic of their own beyond the
    // CASL gate) over d.8b's deps.webhookContainerAdmin/deps.webhookTokenIssuer/
    // Lister/Revoker instances, mirroring the API-key trio immediately
    // above line for line.
    const createAccountWebhookContainer = new CreateAccountWebhookContainer({ webhookContainerAdmin: deps.webhookContainerAdmin });
    const updateAccountWebhookContainer = new UpdateAccountWebhookContainer({ webhookContainerAdmin: deps.webhookContainerAdmin });
    const disableAccountWebhookContainer = new DisableAccountWebhookContainer({ webhookContainerAdmin: deps.webhookContainerAdmin });
    const issueAccountWebhookToken = new IssueWebhookToken({ webhookTokenIssuer: deps.webhookTokenIssuer });
    const listAccountWebhookTokens = new ListWebhookTokens({ webhookTokenLister: deps.webhookTokenLister });
    const revokeAccountWebhookToken = new RevokeWebhookToken({ webhookTokenRevoker: deps.webhookTokenRevoker });
    const getAccountWebhookContainerHealth = new GetAccountWebhookContainerHealth({ getWebhookContainerHealth: deps.getWebhookContainerHealth });

    // spec-reconciliation.md decision 7 — three thin wrappers over d.9c's
    // `deps.conflictAdmin` (indexing/'s `ConflictAdmin` port), mirroring the
    // webhook-container/API-key trios immediately above line for line —
    // no authorization/validation logic of their own beyond the CASL gate
    // each use case's own `assertCan` call already applies.
    const listConflicts = new ListConflicts({ conflictAdmin: deps.conflictAdmin });
    const dismissConflict = new DismissConflict({ conflictAdmin: deps.conflictAdmin });
    const revertResolution = new RevertResolution({ conflictAdmin: deps.conflictAdmin });

    const accountsMeter = metrics.getMeter("@knowhow/accounts");
    // One counter, labelled by the flow an outage blocked (login already counts sso_unavailable itself).
    const ssoUnavailable = accountsMeter.createCounter("knowhow.accounts.sso.unavailable");
    const ssoFor = (route: SsoRoute) => countSsoUnavailable(deps.sso.login, ssoUnavailable, route);
    const ssoAdmin = { admin: deps.sso.admin };
    const sso: NonNullable<AccountsServerDeps["sso"]> = {
      resolveLoginMethod: new ResolveLoginMethod({ sso: deps.sso.login }),
      completeSsoLogin: new CompleteSsoLogin({
        sso: deps.sso.login,
        userRepository: accountsUserRepository,
        invitationRepository: accountsInvitationRepository,
        sessionStore: accountsSessionStore,
        secureTokenGenerator: accountsSecureTokenGenerator,
        clock: ACCOUNTS_SYSTEM_CLOCK,
        sessionTtlMs: deps.accountsConfig.sessionTtlMs,
        ...(directorySync && { directorySync }),
        metrics: {
          loginFailures: accountsMeter.createCounter("knowhow.accounts.sso.login.failures"),
          loginSuccesses: accountsMeter.createCounter("knowhow.accounts.sso.login.successes"),
          jitProvisioned: accountsMeter.createCounter("knowhow.accounts.sso.jit_provisioned"),
        },
      }),
      getSsoConfig: new GetSsoConfig(ssoAdmin),
      configureSso: new ConfigureSso(ssoAdmin),
      updateSsoConfig: new UpdateSsoConfig(ssoAdmin),
      disableSso: new DisableSso(ssoAdmin),
      redirectBaseUrl: deps.sso.redirectBaseUrl,
      available: deps.sso.available,
    };

    // Audit export: present only when the installed plugin has an audit facet (docs/tenant-guides/audit-export.md).
    // `emit` counts every offered event once (sent|failed|timeout|dropped|capture_failed); a call that never settles is `emit.reclaimed`, so the outcomes sum to the events offered.
    const audit: AccountsServerDeps["audit"] = deps.sso.audit
      ? ((facet) => {
          const emitCounter = accountsMeter.createCounter("knowhow.accounts.audit.emit");
          const emitter = new PluginAuditEmitter({
            sink: facet.sink,
            counter: emitCounter,
            reclaimedCounter: accountsMeter.createCounter("knowhow.accounts.audit.emit.reclaimed"),
            durationHistogram: accountsMeter.createHistogram("knowhow.accounts.audit.emit.duration", { description: "seconds a plugin audit sink call really took, by result", unit: "s", advice: { explicitBucketBoundaries: [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 30] } }),
          });
          registerAuditEmitInFlightGauge(accountsMeter, emitter);
          console.info("accounts: audit export enabled", { emitBudgetMs: AUDIT_EMIT_BUDGET_MS, maxInFlight: AUDIT_MAX_IN_FLIGHT, tickIntervalMs: AUDIT_TICK_INTERVAL_MS });
          return { emitter, emitCounter, admin: guardAuditAdmin(facet.admin, { counter: accountsMeter.createCounter("knowhow.accounts.audit.admin"), durationHistogram: accountsMeter.createHistogram("knowhow.accounts.audit.admin.duration", { description: "seconds a plugin audit management call really took, by port method", unit: "s", advice: { explicitBucketBoundaries: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 8, 30, 50] } }) }) };
        })(deps.sso.audit)
      : undefined;
    const login = new Login({
      userRepository: accountsUserRepository,
      passwordHasher: accountsPasswordHasher,
      sessionStore: accountsSessionStore,
      secureTokenGenerator: accountsSecureTokenGenerator,
      clock: ACCOUNTS_SYSTEM_CLOCK,
      sessionTtlMs: deps.accountsConfig.sessionTtlMs,
      sso: deps.sso.login,
      metrics: { ssoLoginFailures: accountsMeter.createCounter("knowhow.accounts.sso.login.failures") },
    });

    const acceptInvitation = new AcceptInvitation({
      sso: ssoFor("accept_invitation"),
      invitationRepository: accountsInvitationRepository,
      sessionStore: accountsSessionStore,
      passwordHasher: accountsPasswordHasher,
      secureTokenGenerator: accountsSecureTokenGenerator,
      clock: ACCOUNTS_SYSTEM_CLOCK,
      sessionTtlMs: deps.accountsConfig.sessionTtlMs,
    });

    // plan-first-run.md Phase 3.
    const inviteLink: AccountsServerDeps["inviteLink"] = {
      getInviteLinkStatus: new GetInviteLinkStatus({
        inviteLinkRepository: accountsInviteLinkRepository,
        clock: ACCOUNTS_SYSTEM_CLOCK,
      }),
      createInviteLink: new CreateInviteLink({
        sso: ssoFor("invite_link_create"),
        inviteLinkRepository: accountsInviteLinkRepository,
        secureTokenGenerator: accountsSecureTokenGenerator,
        clock: ACCOUNTS_SYSTEM_CLOCK,
      }),
      revokeInviteLink: new RevokeInviteLink({ inviteLinkRepository: accountsInviteLinkRepository }),
      previewInviteLink: new PreviewInviteLink({
        sso: ssoFor("invite_link_preview"),
        inviteLinkRepository: accountsInviteLinkRepository,
        clock: ACCOUNTS_SYSTEM_CLOCK,
      }),
      joinViaInviteLink: new JoinViaInviteLink({
        sso: ssoFor("invite_link_join"),
        inviteLinkRepository: accountsInviteLinkRepository,
        clock: ACCOUNTS_SYSTEM_CLOCK,
        sessionStore: accountsSessionStore,
        passwordHasher: accountsPasswordHasher,
        secureTokenGenerator: accountsSecureTokenGenerator,
        sessionTtlMs: deps.accountsConfig.sessionTtlMs,
      }),
    };

    const accountsServerDeps: AccountsServerDeps = {
      registerAccount,
      getInstallStatus: new GetInstallStatus({ userRepository: accountsUserRepository }),
      sso,
      ...(audit && { audit }),
      login,
      logout,
      resolveSession,
      inviteMember,
      acceptInvitation,
      listMembers,
      changeRole,
      removeMember,
      revokeInvitation,
      inviteLink,
      requestPasswordReset,
      resetPassword,
      issueAccountApiKey,
      listAccountApiKeys,
      revokeAccountApiKey,
      registerAccountOAuthClient,
      listAccountOAuthClients,
      revokeAccountOAuthClient,
      createAccountWebhookContainer,
      updateAccountWebhookContainer,
      disableAccountWebhookContainer,
      issueAccountWebhookToken,
      listAccountWebhookTokens,
      revokeAccountWebhookToken,
      getAccountWebhookContainerHealth,
      listConflicts,
      dismissConflict,
      revertResolution,
      getConnectorHealth,
      getConnectorFailingDocuments,
      ...(getActivity ? { getActivity } : {}),
      getWebhookHealth,
      getEnrichmentLayerConfig,
      updateEnrichmentLayerConfig,
      indexingPolicy,
      agentKeys: { issueAgentKey, listAgentKeys, revokeAgentKey, ...(deps.agentNotesAdmin && { deleteAgentNote: new DeleteAgentNoteByRef({ deleter: deps.agentNotesAdmin.deleter, adminDeletes: accountsMemberCounters.adminDeletes }) }) },
      agentNotesEnabled: deps.agentNotesEnabled,
      ...(deps.memoryCosting && { memoryCosting: deps.memoryCosting }),
      groups: composeGroupHandlers(accountsGroupRepository, deps.groups.maxGroupsPerMember, groupInstruments),
      projects: deps.projectsManagement,
      ...(deps.conventionRuleAdmin && {
        conventionRules: {
          listAccountConventionRules: new ListAccountConventionRules({ admin: deps.conventionRuleAdmin }),
          decideAccountConventionRule: new DecideAccountConventionRule({ admin: deps.conventionRuleAdmin }),
          bulkApproveAccountConventionRules: new BulkApproveAccountConventionRules({ admin: deps.conventionRuleAdmin }),
        },
      }),
      getConfluencePageReport,
      retryAccountConnectorSync,
      clearAccountConnectorQuarantine,
      redeliverAccountParkedEvents,
      getLlmUsageSummary,
      getLlmTotalCost,
      listLlmUsageEntries,
      exportLlmUsageCsv,
      // docs/plans/plan-complete-wiki.md Phase 4 gap-fix — `undefined`
      // when `deps.wikiConfig.confluenceExport.enabled` is `false` (see the
      // hoisted `let` declarations' own comment above), so
      // `wikiExportRouteContext` stays `undefined` and the three
      // `/api/accounts/wiki/confluence-export-config*` routes 404 rather
      // than 500 on a missing dependency.
      createWikiConfluenceExportConfig: deps.createWikiConfluenceExportConfigForHttp,
      updateWikiConfluenceExportConfig: deps.updateWikiConfluenceExportConfigForHttp,
      disableWikiConfluenceExportConfig: deps.disableWikiConfluenceExportConfigForHttp,
      confluenceExportIntervalMs: deps.wikiConfig.confluenceExport.intervalMs,
      publicSignupEnabled: deps.accountsConfig.publicSignupEnabled,
      oauthResolutionEnabled: deps.identityConfig.oauthEnabled,
      sessionTtlMs: deps.accountsConfig.sessionTtlMs,
      trustedProxyHops: deps.accountsConfig.trustedProxyHops,
      meter: metrics.getMeter("@knowhow/accounts"),
    };

    // `/ready` gates on the SAME default-pool `SELECT 1` readiness check
    // as mcp-server/'s and wiki/'s own (d.10/d.11 above).
    const { server: accountsHttpServer } = createAccountsServer(accountsServerDeps, {
      readinessCheck: async () => {
        try {
          await deps.pools.default.query("SELECT 1");
          return true;
        } catch {
          return false;
        }
      },
    });

    const accountsHttpPort = deps.accountsConfig.port ?? DEFAULT_ACCOUNTS_HTTP_PORT;
    // A bind failure (e.g. EADDRINUSE) surfaces asynchronously via the
    // server's OWN 'error' event, not a thrown/rejected exception from
    // .listen() — by the time it fires, this try/catch has already
    // returned, so it can never see it. Without this listener, that event
    // is an unhandled 'error', which Node treats as an uncaught exception
    // and crashes the WHOLE process (mcp/wiki/skills included) —
    // exactly what the try/catch above exists to prevent.
    accountsHttpServer.on("error", (error) => {
      // eslint-disable-next-line no-console
      console.error("accounts: transport failed after starting — surface disabled", error);
    });
    accountsHttpServer.listen(accountsHttpPort);
  } catch (cause) {
    // eslint-disable-next-line no-console
    console.error("accounts: failed to start transport — surface disabled", cause);
  }
}

// d.8b — DeliverPushEvents' resolveContextDefaults callback (see the call
// site's own doc comment for the full rationale). A factory rather than a
// bare top-level function since it closes over the two store instances the
// composition root already constructed — never a second PgPushInboxStore/
// PgWebhookContainerStore.
function makeResolveWebhookContextDefaults(
  pushInboxStore: PgPushInboxStore,
  webhookContainerStore: PgWebhookContainerStore,
): (containerRef: string) => Promise<ContextDefaults> {
  return async (containerRef: string): Promise<ContextDefaults> => {
    const pendingRefs = await pushInboxStore.listPendingContainerRefs();
    const owningRef = pendingRefs.find((ref) => ref.containerRef === containerRef);
    if (!owningRef) {
      throw new Error(
        `connectors/webhook: DeliverPushEvents asked to resolve context defaults for containerRef "${containerRef}", which is no longer pending`,
      );
    }
    const container = await webhookContainerStore.findById(owningRef.tenantId, containerRef);
    if (!container) {
      throw new Error(
        `connectors/webhook: webhook_container "${containerRef}" not found for tenant "${owningRef.tenantId}" at delivery time`,
      );
    }
    return { scopes: [...container.scopes], trustTier: container.trustTier, sensitivity: container.sensitivity };
  };
}

// d.8b — DeliverManifestReconciliations' isReconciliationEligible callback
// (see the call site's own doc comment for the full rationale). Same
// factory shape as makeResolveWebhookContextDefaults above.
function makeIsReconciliationEligible(
  webhookContainerStore: PgWebhookContainerStore,
  webhookTokenLister: PgWebhookTokenLister,
): (tenantId: string, containerRef: string) => Promise<boolean> {
  return async (tenantId: string, containerRef: string): Promise<boolean> => {
    const container = await webhookContainerStore.findById(tenantId, containerRef);
    if (!container || container.status !== "active" || !container.fullSyncEnabled) {
      return false;
    }
    const tokens = await webhookTokenLister.list({ tenantId });
    return tokens.some((token) => token.containerId === containerRef && token.status === "active");
  };
}

// d.14 — packages/admin's static-file server (docs/adr/0005). Gated on BOTH
// `adminConfig.uiEnabled` AND `accountsConfig.transportEnabled` (D9 —
// "ADMIN_UI_ENABLED is inert when ACCOUNTS_HTTP_TRANSPORT_ENABLED is off":
// the SPA is inert without its API, so there is no point serving it when
// accounts/'s transport didn't start). Same log-and-skip try/catch as
// wireAccountsHttpTransport above — a broken admin surface must not take
// down anything else already bound.
function wireAdminStaticServer(
  adminConfig: ReturnType<typeof loadAdminConfig>,
  accountsConfig: ReturnType<typeof loadAccountsConfig>,
): void {
  if (!adminConfig.uiEnabled || !accountsConfig.transportEnabled) {
    return;
  }
  try {
    const { server: adminHttpServer } = createAdminServer({ staticDir: adminConfig.staticDir });
    const adminHttpPort = adminConfig.port ?? DEFAULT_ADMIN_HTTP_PORT;
    // Same reasoning as accountsHttpServer's 'error' listener above — a
    // bind failure fires asynchronously, after this try/catch has already
    // returned, so it needs its own handler or it crashes the process.
    adminHttpServer.on("error", (error) => {
      // eslint-disable-next-line no-console
      console.error("admin: transport failed after starting — surface disabled", error);
    });
    adminHttpServer.listen(adminHttpPort);
  } catch (cause) {
    // eslint-disable-next-line no-console
    console.error("admin: failed to start transport — surface disabled", cause);
  }
}

/** What the host hands an SSO plugin (composition-root injection of trusted code; never a cross-module port). */
function buildSsoPluginDeps(defaultPool: TenantPoolMap["default"], allowPrivateNetwork: boolean): SsoPluginDeps {
  const ssoMeter = metrics.getMeter("@knowhow/sso-plugin");
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("KNOWHOW_SSO_")) env[key] = value;
  }
  /* eslint-disable no-console */
  return {
    db: defaultPool,
    isAllowedHost: (url) => isAllowedHostInProduction(url, { allowPrivateNetwork }),
    env,
    now: () => new Date(),
    log: {
      info: (msg, fields) => console.info(msg, fields ?? {}),
      warn: (msg, fields) => console.warn(msg, fields ?? {}),
      error: (msg, fields) => console.error(msg, fields ?? {}),
    },
    counter: makePluginCounter(ssoMeter, (reason, name) => {
      console.warn("sso-plugin: counter dropped", { reason, name });
    }),
  };
  /* eslint-enable no-console */
}

function logDedupMode(indexingConfig: ReturnType<typeof loadIndexingConfig>): void {
  if (indexingConfig.skipUnchanged !== undefined && indexingConfig.skipUnchanged !== "off") {
    // eslint-disable-next-line no-console
    console.log(`indexing: ingest dedup ${indexingConfig.skipUnchanged} mode configured`, {
      saltId: dedupSaltId(indexingConfig.dedupSalt ?? ""),
    });
  }
}

function warnSsoConfig(ssoPluginConfig: ReturnType<typeof loadSsoPluginConfig>): void {
  const legacySsoEnv = legacySsoEnvNames();
  if (legacySsoEnv.length > 0 && ssoPluginConfig.pluginName === null) {
    // eslint-disable-next-line no-console
    console.warn(`sso: ${legacySsoEnv.join(", ")} no longer have any effect and no KNOWHOW_SSO_PLUGIN is set: every tenant signs in with a password, including tenants that enforced SSO`);
  }
  if (ssoPluginConfig.pluginName !== null && ssoPluginConfig.allowPrivateNetwork) {
    // eslint-disable-next-line no-console
    console.warn("sso: KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK is on: any tenant admin can make this server call internal hosts");
  }
}

async function migrateWithSso(defaultDbUrl: string | undefined, ssoMigrations: ExtraMigrationModule["migrations"]): Promise<void> {
  const migrationPool = new Pool({
    connectionString: defaultDbUrl,
    connectionTimeoutMillis: 5_000,
  });
  try {
    // One dedicated connection: BEGIN/DDL/COMMIT must all run on the same session, which a bare Pool does not guarantee.
    const migrationClient = await migrationPool.connect();
    try {
      await runMigrations(migrationClient, ssoMigrations.length > 0 ? [{ module: "enterprise-sso", migrations: ssoMigrations }] : []);
    } finally {
      migrationClient.release();
    }
  } finally {
    await migrationPool.end();
  }
}

async function main(): Promise<void> {
  // a. OTel SDK bootstrap — first.
  initOtel();

  // b. Tenant pool map — declared, 'default' entry only. Loaded here too
  // (not just inside `buildTenantPoolMap`) because the migration runner
  // below (c.) needs `defaultDbUrl` for its own, deliberately SEPARATE,
  // untimed pool — a second cheap/pure read of the same env vars, not a
  // second source of truth.
  const tenancyConfig = loadTenancyConfig();
  const pools = buildTenantPoolMap();

  // Load every module's config namespace up front (rule 13: each loader
  // reads only its own prefix).
  loadLlmUsageConfig();
  const llmProviderConfig = loadLlmProviderConfig();
  const embeddingConfig = loadEmbeddingConfig();
  const rerankingConfig = loadRerankingConfig();
  loadEnrichmentConfig();
  const identityConfig = loadIdentityConfig();
  const indexingConfig = loadIndexingConfig();
  // plan-workstream-7 D6 (Phase 3, inert): log the observable dedup identity once. The
  // salt string and fingerprint are never logged, only the first 8 hex of sha256(salt).
  logDedupMode(indexingConfig);
  const codeAnalysisConfig = loadCodeAnalysisConfig();
  const connectorsConfig = loadConnectorsConfig();
  // projects/ Phase 2: fail fast on a bad or cross-tenant-overlapping CONNECTORS_CODE_ROOTS (S3). Wired into the code
  // source descriptor by Phase 3's composition; validated here so a bad value stops boot rather than the first request.
  const codeRootsConfig = loadCodeRootsConfig();
  const projectsConfig = loadProjectsConfig();
  // Phases 7A-7D: GitHub App connections, repo mirror and pasted tokens. Default off; a half-configured secret store stops boot.
  const projectsGithubConfig = loadProjectsGithubConfig(projectsConfig);
  const projectsCredentialedConfig = loadProjectsCredentialedConfig(projectsConfig);
  requireSkipUnchangedForNotion(connectorsConfig.notion.enabled, indexingConfig.skipUnchanged);
  const connectorsWebhookConfig = loadConnectorsWebhookConfig();
  const agentNotesConfig = loadAgentNotesConfig();
  const mcpServerConfig = loadMcpServerConfig();
  const searchConfig = loadSearchConfig();
  const wikiConfig = loadWikiConfig();
  const skillsConfig = loadSkillsConfig();
  const accountsConfig = loadAccountsConfig();
  // docs/specs/spec-activity.md — one in-process registry/recorder pair each,
  // shared by the writer (SyncContainer/Search) and the accounts reader.
  // Not constructed at all when ACTIVITY_ENABLED=false.
  const activityEnabled = loadActivityConfig().enabled;
  const syncActivity = activityEnabled ? new InMemorySyncActivity(() => randomUUID()) : undefined;
  const queryActivity = activityEnabled ? new InMemoryQueryActivity() : undefined;
  const adminConfig = loadAdminConfig();
  const reconciliationConfig = loadReconciliationConfig();
  // _llmUsageConfig/_enrichmentConfig carry only Phase-0-era top-level toggles
  // (`enabled`) that no wiring step below consumes yet — enrichment has no
  // on/off switch (its ports are always wired), usage recording is
  // structurally unavoidable (see below); the leading underscore documents
  // the still-unconsumed value to SonarQube's S1854 dead-store check.
  // `identityConfig.oauthEnabled` IS
  // now consumed below (d.2c, Phase 2 of plan-oidc-machine-credentials.md);
  // `identityConfig.apiKeyHeader` still has no consumer — mcp-server/'s real
  // HTTP edge (adapters/http/edge.ts) extracts credentials from a fixed
  // `Authorization: Bearer` header. `indexingConfig`/`connectorsConfig` ARE
  // consumed below (d.7/d.8); `mcpServerConfig`/`searchConfig` ARE consumed
  // below (d.9/d.10) as of this stage.

  // c. Migration runner (D5) — real invocation, but deliberately NOT against
  // `pools.default`. Cross-module-call discipline (architecture rule 12):
  // treat this like a remote call — let failures surface instead of
  // assuming success.
  //
  // `buildTenantPoolMap`'s 30s `statement_timeout`/`query_timeout` (D8) exist
  // for accounts/admin's own request-serving fail-closed needs, but that
  // same pool is also shared with mcp-server/wiki/indexing — and a schema
  // migration (e.g. `CREATE INDEX` or a backfill over an already-populated
  // table) can legitimately run far longer than 30s. This is a one-time
  // boot step, not a user-facing request that needs to fail closed quickly,
  // so migrations run on their OWN short-lived, untimed pool against the
  // same connection string — never on `pools.default` — closed once
  // migrations finish. (A `SET statement_timeout` on a checked-out
  // `pools.default` connection would only cover half the problem:
  // `query_timeout` is enforced client-side by node-postgres per the
  // Pool's own constructor options, not a Postgres GUC, so it cannot be
  // overridden per-connection after the fact — only a pool built without
  // it in the first place is exempt.)
  // The optional SSO plugin loads before the migration run so its migrations ride the same ledger. Its factory must
  // not query the database (the schema does not exist yet). Unset KNOWHOW_SSO_PLUGIN means no import is attempted.
  const ssoPluginConfig = loadSsoPluginConfig();
  // The built-in OIDC SSO is gone: an upgrade that still carries its settings would silently fall back to password
  // login for every tenant, including ones that enforced SSO. Say so at boot.
  warnSsoConfig(ssoPluginConfig);
  const ssoLoaded = await loadSsoPlugin(ssoPluginConfig, buildSsoPluginDeps(pools.default, ssoPluginConfig.allowPrivateNetwork));
  await migrateWithSso(tenancyConfig.defaultDbUrl, ssoLoaded.migrations);

  // d. Phase 1 wiring — tenancy -> llm-usage -> llm-provider -> identity ->
  // embedding -> enrichment (spec-modules.md's dependency order), followed
  // by Phase 2's indexing/ wiring, Phase 3's connectors/* wiring, and Phase
  // 4's search/ + mcp-server/ wiring below.

  // d.1 — tenancy/'s own fixed connection (spec-tenancy.md decision 3): wired
  // once to the 'default' pool, never routed through the pool-map mechanism
  // it provides to everyone else. Every other tenant-owning module below
  // depends on this same `tenantResolver` instance.
  const tenantResolver: TenantResolver = new PgTenantResolver(pools.default);

  // d.2 — identity/'s fixed default-pool connection (spec-identity.md:
  // resolution must work before any tenant context exists, so its adapter is
  // pinned to the SAME pool instance as tenancy/'s, never a per-tenant one) +
  // its `TenantResolver` dependency (the usability gate composed on top of a
  // successful credential lookup). Consumed at mcp-server/'s request edge
  // (d.10 below).
  // Own module-scoped meter (architecture rule 13 — a module's metrics are
  // wired under that module's own namespace, never commingled with another
  // module's), matching the licensingMeter/connectorsWebhookMeter/searchMeter
  // pattern used elsewhere in this file — the shared `meter` variable (d.3
  // below, @knowhow/llm-provider) isn't constructed yet at this point in the
  // wiring sequence (plan deviation: the plan cited reusing that `meter`
  // instance, but it doesn't exist this early — see final report). Created
  // ahead of apiKeyStore (moved up from its original d.2c position) so
  // identityResolutionRoleFallback exists in time to wire into every
  // resolve-with-role.ts caller, not just the OAuth one.
  const identityMeter = metrics.getMeter("@knowhow/identity");
  const identityResolutionRoleFallback = identityMeter.createCounter("identity_resolution_role_fallback_total", {
    description:
      "resolve-time reads that ran WITHOUT the least-privilege identity_resolution role (role not provisioned, or provisioning drift) — see resolve-with-role.ts",
  });
  const apiKeyStore = new PgApiKeyStore(pools.default, identityResolutionRoleFallback);
  // plan-rag-gaps-2026-12.md Phase 7: counters for credential default scopes (closed label: credential=api_key).
  const credentialDefaultScopesApplied = createCredentialDefaultScopesApplied(identityMeter);
  if (!identityConfig.credentialDefaultScopesEnabled) {
    // Stored defaults cannot be counted here (a cross-tenant read would bypass RLS), so this logs unconditionally.
    // eslint-disable-next-line no-console
    console.warn("identity: IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED=false — api_key default scopes are ignored; keys that carry one resolve with no default scopes");
  }
  const apiKeyResolver: IdentityResolver = new ApiKeyResolver(apiKeyStore, tenantResolver, {
    defaultScopesEnabled: identityConfig.credentialDefaultScopesEnabled,
    defaultScopesApplied: credentialDefaultScopesApplied,
  });

  // d.2c — identity/'s OAuth resolver (spec-oidc-machine-credentials.md), same default-pool
  // pinning and shared tenantResolver as apiKeyResolver above. IDENTITY_OAUTH_ENABLED-gated:
  // when off, mcp-server never receives an oauth entry in its dispatch map, so an incoming
  // JWT-shaped Bearer token resolves to plain `unauthenticated` — identical in outcome to
  // today's behavior for any token api_key doesn't recognize (see Phase 2's Observability &
  // rollback note in the plan for the precise, non-overstated version of that claim).
  const oauthResolutionFailures = identityMeter.createCounter("identity_oauth_resolution_failures_total", {
    description: "OAuth machine-credential resolution failures at mcp-server's edge, by reason",
  });
  const oauthClientStore = new PgOAuthClientStore(pools.default, identityResolutionRoleFallback); // implements OAuthClientStore + OAuthClientWriter
  // No timeoutMs param — JwksOAuthTokenVerifierDeps (Phase 1) has no such
  // field; FETCH_TIMEOUT_MS is an internal constant of the adapter, not
  // constructor-configurable (plan deviation — see final report). Defaults
  // (isAllowedHost/createJwks/fetchImpl) give the real production SSRF guard.
  const oauthTokenVerifier = new JwksOAuthTokenVerifier();
  const oauthResolver: IdentityResolver = new OAuthResolver(oauthClientStore, oauthTokenVerifier, tenantResolver, oauthResolutionFailures);
  // One agent-key resolver instance (and rejected counter) for the notes listener and /mcp. It is registered on /mcp
  // only under AGENT_NOTES_MCP_WRITE_ENABLED: flag off, a knk_ token there stays an unknown credential (401).
  // plan-memory-groups.md D1/D2: ONE live membership bridge (accounts' ListMemberGroupIds) behind both ports. Always on (owner decision 2026-12-29). Never memoised (a TTL would be a revocation delay); every failure is fail-closed by its caller.
  const groupDirectoryConfig = loadGroupDirectoryConfig();
  const groupRepository = new PgGroupRepository(pools.default);
  const listMemberGroupIds = new ListMemberGroupIds({ groups: groupRepository, directoryMaxStalenessMs: groupDirectoryConfig.maxStalenessMs });
  const memberGroups = createMemberGroups(listMemberGroupIds, {
    memberGroups: new ListMemberGroups({ groups: groupRepository, directoryMaxStalenessMs: groupDirectoryConfig.maxStalenessMs }),
    existingGroupIds: new ExistingGroupIds({ groups: groupRepository }),
  });
  const agentNotesPushSource = agentNotesSourcedPushSourceWith(memberGroups);
  const agentKeyResolver = new AgentKeyResolver(
    new PgAgentKeyStore(pools.default),
    tenantResolver,
    createAgentKeyRejectedCounter(metrics.getMeter("@knowhow/identity")),
    Date.now,
    createAgentKeyResolvedCounter(metrics.getMeter("@knowhow/identity")),
    { lookup: memberGroups, counter: createGroupLookupCounter(metrics.getMeter("@knowhow/identity")), duration: createGroupLookupDuration(metrics.getMeter("@knowhow/identity")) },
  );
  const mcpIdentityResolver: IdentityResolver = new DispatchingIdentityResolver({
    api_key: apiKeyResolver,
    ...(agentNotesConfig.mcpWriteEnabled ? { agent_note_key: agentKeyResolver } : {}),
    ...(identityConfig.oauthEnabled ? { oauth: oauthResolver } : {}),
  });

  // d.3 — llm-usage/'s RecordUsage + its own TenantResolver dependency
  // (plan-phase-1.md "2. llm-usage/"). `PgUsageRecorder` accepts the tenant
  // pool map (today just 'default') and runs the resolve-then-acquire
  // sequence itself for every tenant-scoped write.
  const usageRecorder = new PgUsageRecorder(pools, tenantResolver);
  const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

  // docs/specs/spec-llm-usage-dashboard.md Decision 1 (plan-llm-usage-
  // dashboard.md WP1/WP2) — the read-side counterpart to the write-side
  // usageRecorder immediately above: SAME (pools, tenantResolver)
  // constructor convention (architecture rule 5), a SEPARATE adapter
  // instance since PgUsageRecorder/PgUsageQuery are different classes with
  // different responsibilities (write vs. read), same split as every other
  // module's own writer/reader adapter pair in this file.
  const usageQuery = new PgUsageQuery(pools, tenantResolver);
  const getUsageSummary = new GetUsageSummary(tenantResolver, usageQuery);
  const getTotalCost = new GetTotalCost(tenantResolver, usageQuery);
  const listUsageEntries = new ListUsageEntries(tenantResolver, usageQuery);

  // d.4 — THE STRUCTURAL GUARANTEE (spec-llm-observability.md;
  // plan-phase-1.md "3. llm-provider/"). `LLM_PROVIDER` is read ONCE here to
  // select which `RawChatModel` adapter is constructed; that adapter is
  // ALWAYS wrapped as `InstrumentedChatModel` before injection into
  // enrichment/'s implementation — there is no code path in this file (or
  // anywhere else in the repo, per the boundary lint + the grep noted at the
  // top of this file) that hands a raw adapter to enrichment/ directly. The
  // Tracer/Meter are obtained from the SAME global NodeSDK `initOtel()`
  // registered above — `llm-provider/` never constructs its own SDK/exporter.
  const tracer = trace.getTracer("@knowhow/llm-provider");
  const meter = metrics.getMeter("@knowhow/llm-provider");
  const rawChatModel: RawChatModel = selectRawChatModel(llmProviderConfig, meter);
  const chatModel: ChatModel = new InstrumentedChatModel(rawChatModel, recordUsage, tracer, meter, {
    scopeLabel: "general",
  });

  // d.5 — enrichment/'s single implementation class, built only in terms of
  // the ChatModel port above (never a raw adapter — see d.4). `LlmEnricher`
  // implements BOTH freeze-#1 per-consumer ports (`Enricher` for indexing/,
  // `QueryRewriter` for search/). The `Enricher` (ingest) arm is consumed
  // below at d.7; `QueryRewriter` (query arm) has no consumer until search/
  // (Phase 4).
  const enricher = new LlmEnricher(chatModel);

  // docs/plans/plan-feihoa-indexing-provider.md Phase 5; ADR 0008 — indexing/'s
  // three enrichment consumers (`DocumentIngestService`, `BuildRaptorTree`,
  // `DetectCommunities`, all rewired below at d.7/d.7b/d.9b) get their OWN
  // raw/instrumented/enricher trio, resolved from `INDEXING_LLM_PROVIDER`
  // rather than sharing the general `enricher` instance just above. This is
  // what lets a self-hosted deployment point indexing's bulk enrichment
  // traffic at an unrestricted Feihoa model while `search`/`wiki`/
  // `reconciliation` keep using the general `LLM_PROVIDER` (ADR 0008's
  // "Decision" — the two concerns are allowed to diverge because indexing's
  // enrichment prompts are drawn from tenant-controlled document content,
  // not end-user queries).
  //
  // Constructed UNCONDITIONALLY, even when `INDEXING_LLM_PROVIDER` is unset
  // (falls back to `llmProviderConfig.provider ?? "lm-studio"`, the SAME
  // default-resolution order `selectRawChatModel` already applies internally
  // for `provider`, kept in lockstep here so the two never diverge) — no
  // identity-comparison short-circuit to reuse the general trio when the two
  // providers happen to match. That optimization was deliberately rejected
  // (plan-feihoa-indexing-provider.md Phase 5 "Why last"): a second cheap,
  // one-time boot-time object is not worth the extra branching for future
  // edits to get wrong. One accepted, real consequence: indexing's three
  // consumers now record usage through a SECOND `InstrumentedChatModel`
  // instance wrapping the same underlying provider as the general one in the
  // common (unset `INDEXING_LLM_PROVIDER`) case, so `llm-usage`'s ledger gets
  // two rows per logically-identical call pattern, distinguishable only by
  // which `LlmEnricher` instance made the call — arguably a benefit
  // (per-consumer usage attribution), not just redundancy.
  // No `?? "lm-studio"` here — `selectRawChatModel` already applies that
  // same default internally (`const provider = config.provider ?? "lm-studio"`),
  // so resolving it a second time here would just be a second place to keep
  // in lockstep with that default if it ever changes.
  const indexingProvider = indexingConfig.llmProvider ?? llmProviderConfig.provider;
  const indexingRawChatModel: RawChatModel = selectRawChatModel(
    { ...llmProviderConfig, provider: indexingProvider },
    meter,
  );
  const indexingChatModel: ChatModel = new InstrumentedChatModel(indexingRawChatModel, recordUsage, tracer, meter, {
    scopeLabel: "indexing",
  });
  const indexingEnricher = new LlmEnricher(indexingChatModel);

  // d.6 — embedding/'s @xenova/transformers adapter, constructed with the
  // pinned model id from config (spec-indexing.md "Embedding model").
  // Consumed below at d.7 (indexing/'s ingest path); search/ (query) depends
  // on the same port but that consumer isn't wired until Phase 4.
  const embedder: Embedder = new XenovaEmbedder(embeddingConfig.model);

  // reranking/'s @xenova/transformers cross-encoder adapter
  // (docs/plans/plan-cross-encoder-reranking.md Phase 3), constructed here
  // alongside the Embedder above — same lazy-load discipline (constructing
  // the adapter must not itself download/initialize the model; only an
  // actually-called `scorePairs` does). Consumed below at d.9 (search/'s
  // Search construction); always wired regardless of SEARCH_RERANK_ENABLED
  // so a disabled flag costs no startup memory/time, only a lazy-load that
  // never triggers. `buildReranker` (bootstrap/reranker.js) owns the
  // BoundedConcurrencyReranker/MemoizingReranker wrap order and why — see
  // its own docstring.
  const reranker: Reranker = buildReranker(rerankingConfig);

  // Assert the schema-fixed embedding width BEFORE constructing anything
  // that depends on it (plan-phase-2.md "Embedder" — "a mismatch is a fatal
  // wiring error, not a runtime degrade"): the `vector(384)` column width in
  // indexing/'s `embeddings` table migration is not negotiable at runtime.
  const REQUIRED_EMBEDDING_DIMENSIONS = 384;
  if (embedder.dimensions !== REQUIRED_EMBEDDING_DIMENSIONS) {
    throw new Error(
      `fatal: embedder.dimensions (${embedder.dimensions}) does not match the ` +
        `schema-fixed vector(${REQUIRED_EMBEDDING_DIMENSIONS}) column width`,
    );
  }

  // `warmupReranker` (bootstrap/reranker.js) owns the eager cold-load-pay-
  // down + disabled-flag-costs-nothing + failed-warmup-never-fails-startup
  // rationale, shared verbatim with the CLI composition root
  // (`wiki-admin-cli.ts`, whose `export-confluence` command's
  // `GetPage.execute` calls do exercise search too) — see its own docstring.
  //
  // Run alongside the tokenizer load below via `Promise.all`, not a second
  // sequential `await` (code-review finding, fixed 2026-08-13): the two are
  // independent cold-start ML resource loads with no data dependency
  // between them, so serializing them only adds their costs together
  // instead of paying `max(warmup, tokenizerLoad)` once at boot.

  // d.7 — indexing/'s Tokenizer/Chunker/DocumentIngestService, plus the
  // VectorStore/DocumentStore Postgres adapters (docs/plans/plan-phase-2.md
  // "Cross-module wiring").
  //
  // Tokenizer: embedding/'s additive `XenovaTokenCounter` export (a sibling
  // of `Embedder`, not a signature change to it — see that export's own doc
  // comment in embedding/adapters/xenova-embedder.ts), wrapped by indexing/'s
  // own `EmbeddingTokenizer` adapter so `Chunker` depends on indexing/domain's
  // `Tokenizer` port, never on an embedding/-owned concrete class
  // (architecture rules 2/3/14 — no deep import into
  // embedding/adapters/xenova-embedder.ts itself). Loading a tokenizer is
  // unavoidably async (network/disk); this is the one new awaited step in
  // this file's wiring besides `runMigrations` — see `XenovaTokenCounter`'s
  // own doc comment for why a synchronous domain-owned `Tokenizer` port still
  // requires an async load somewhere. Defaults to the SAME model id as the
  // `Embedder` above (`INDEXING_TOKENIZER_MODEL` overrides only if a caller
  // deliberately wants token counts computed against a different model).
  const [tokenCounter] = await Promise.all([
    XenovaTokenCounter.create(indexingConfig.tokenizerModel ?? embeddingConfig.model),
    warmupReranker(reranker, searchConfig.rerankEnabled),
  ]);
  const tokenizer: Tokenizer = new EmbeddingTokenizer(tokenCounter);

  const chunker: Chunker = new DefaultChunker(tokenizer, buildChunkerOverrides(indexingConfig));

  // VectorStore + DocumentStore — both take the same (pool map,
  // TenantResolver) constructor dependencies as llm-usage/'s and identity/'s
  // own Postgres adapters (architecture rule 5). `DocumentIngestService`
  // below writes through `documentStore` only — `DocumentStore.writeDocument`
  // lands embedding rows itself, inside its own transaction (see
  // pg-document-store.ts's doc comment) — `vectorStore` is constructed now
  // because it is this phase's other owned adapter (plan-phase-2.md
  // deliverable 6) but has no in-process caller until the Phase-4 read path.
  const pgDocumentStore = new PgDocumentStore(pools, tenantResolver);
  const documentStore: DocumentStore = pgDocumentStore;

  // Layer 4's `GraphStore` adapter (docs/plans/plan-phase-5.md "The AGE
  // GraphStore adapter" decision point): commits to Apache AGE, not the
  // plain-Postgres edge-table fallback (adapters/age/age-graph-store.ts's
  // own header comment records the reasoning). Constructed here, ahead of
  // `DocumentIngestService` below, because Layer 4's write path
  // (`IndexDocument` -> `GraphStore.upsertEntities`) needs it injected at
  // construction time — moved up from its originally-drafted d.9 spot
  // (still reused, unconstructed a second time, by `PgIndexQuery`/
  // `DetectCommunities` further down) once that ordering dependency was
  // caught by typecheck.
  const graphStore: GraphStore = new AgeGraphStore(pools, tenantResolver, createAgeMirrorRetryRecorder(metrics.getMeter("@knowhow/indexing")));

  // docs/plans/plan-improve-code-indexing.md Phase 5 — indexing/'s FIFTH/
  // SIXTH public ports' single shared Postgres adapter, moved up from its
  // originally-drafted d.9c spot (see the reconciliation/community-detection
  // wiring below for that convention) because `DocumentIngestService`
  // immediately below now needs its `EnrichmentLayerConfigResolver` half
  // injected at construction time — the exact same "moved up once an
  // ordering dependency was caught by typecheck" reasoning `graphStore`'s own
  // comment above already documents for Layer 4. Same (pool map,
  // TenantResolver) pair every other indexing/ Postgres adapter in this file
  // already uses; this ONE instance is reused, unconstructed a second time,
  // as `enrichmentLayerConfigAdmin` for d.13's accounts wrapper further down.
  const enrichmentLayerConfigAdmin = new PgEnrichmentLayerConfigStore(pools, tenantResolver);

  // docs/plans/plan-container-indexing-policy.md Phase 2 — the per-container policy
  // store, injected below as `DocumentIngestService`'s resolver (its tenant Layer 2/4
  // layer delegates to `enrichmentLayerConfigAdmin` above). Its
  // `ContainerIndexingPolicyAdmin` face also reaches accounts/ (Phase 4).
  // Read-only project tier (plan-project-onboarding.md Phase 4), shared by the ingest resolver and the store's re-stamping
  // paths so neither can widen what a project switched off. Always wired, whatever PROJECTS_ENABLED says.
  const projectPolicyLookup = toProjectPolicyLookup(new PgProjectStore({ pools, tenantResolver }));
  const containerIndexingPolicyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver, {
    projectPolicy: projectPolicyLookup,
    onEnrichmentBlocked: createEnrichmentBlockedCounter(metrics.getMeter("@knowhow/indexing")),
    // eslint-disable-next-line no-console
    onStampError: createPolicyStampErrorHandler(metrics.getMeter("@knowhow/indexing"), console.error),
  });

  // The single `DocumentIngest` implementation (freeze #2). Exposed via
  // indexing/'s barrel; consumed below at d.8 as connectors/runtime's
  // delivery-path dependency (docs/plans/plan-phase-2.md "Cross-module
  // wiring"; docs/plans/plan-phase-3.md "Cross-module wiring").
  //
  // `enricher` here is the indexing-scoped `indexingEnricher` instance
  // constructed just above d.6 (docs/plans/plan-feihoa-indexing-provider.md
  // Phase 5; ADR 0008), NOT the general `enricher` from d.5 — indexing's
  // enrichment traffic is allowed to route to a different LLM provider than
  // search/wiki/reconciliation's. `embedder` genuinely IS still the SAME
  // shared instance constructed at d.6 below — only the enricher half of
  // this construction is indexing-scoped.
  //
  // `enrichmentLayerConfigResolver` (docs/plans/plan-improve-code-indexing.md
  // Phase 5 — the default flip going live): the SAME `enrichmentLayerConfigAdmin`
  // instance constructed just above, injected here through its narrower
  // `EnrichmentLayerConfigResolver` face (architecture rule 14 — one class,
  // two ports, each consumer depends only on the narrow port it needs).
  //
  // `codeParser`/`codeAnalysisConfig` (docs/plans/plan-code-ast-analysis.md
  // Phase 3, "Composition root" — no kill switch, decided 2026-09-07, this
  // system has never been deployed): a real `TreeSitterCodeParser`, wired
  // unconditionally into both `IndexDocument` and `ReindexDocument` below
  // via `DocumentIngestService`, the same way any other already-decided
  // dependency in this constructor call is wired. `onParseFailure` is the
  // adapter-level half of this phase's observability requirement: fires
  // once per null-returning `parseFile` call with the SPECIFIC
  // guard-size/guard-node-count/guard-timeout/syntax-error reason
  // (tree-sitter-code-parser.ts's own doc comment: "Surfaced only via the
  // adapter's own onParseFailure callback, so a later phase's
  // composition-root logging can report it"). The complementary per-call
  // branch-outcome log (ast | fallback-unsupported-language |
  // fallback-parse-failed) is logged separately, inside
  // `IndexDocument`/`ReindexDocument` themselves (the only place that
  // decision is actually knowable — see their own doc comments) —
  // correlatable with this log by `path`/`language`, both emitted
  // synchronously within the same `parseFile` call.
  const codeParser = new TreeSitterCodeParser({
    guards: codeAnalysisConfig.guards,
    onParseFailure: (reason: CodeParseFailureReason, context: CodeParseFailureContext) => {
      // eslint-disable-next-line no-console
      console.info("indexing: code-analysis parse failure", {
        language: context.language,
        path: context.path,
        failureReason: reason,
      });
    },
  });
  // Grammars load lazily, per language, on first use (`lazyAsync`) — but
  // `parseFile` THROWS if called before its language's grammar is preloaded
  // (tree-sitter-code-parser.ts's own doc comment: a genuine programming
  // error, not a parse-quality failure). Preload every language `supports()`
  // recognizes — Tier 1 AND Tier 2 (Phase 6) — up front (Promise.all, not
  // eight sequential awaits) so the very first real `IndexDocument`/
  // `ReindexDocument` call for ANY supported language never hits that throw:
  // `index-document.ts`/`reindex-document.ts` call `parseFile` whenever
  // `codeParser.supports(language)` is true, which is true for every Tier 2
  // language too, so a Tier 2-only preload list would silently throw (and
  // permanently fail to index) on the first Ruby/Java/Rust/C/C++/C# file.
  // "javascript" is not preloaded separately — it resolves to the SAME
  // "typescript" grammar family internally (tree-sitter-code-parser.ts's
  // `normalizeLanguage`). Reads `SUPPORTED_LANGUAGE_FAMILIES` — the package's
  // own canonical list — rather than a hand-maintained copy of it here, so a
  // future language addition to `normalizeLanguage` can't silently drift out
  // of sync with what this composition root actually preloads.
  await Promise.all(SUPPORTED_LANGUAGE_FAMILIES.map((family) => codeParser.preloadLanguage(family)));
  const documentIngest: DocumentIngest = new DocumentIngestService({
    chunker,
    enricher: indexingEnricher,
    embedder,
    tenantResolver,
    documentStore,
    graphStore,
    // Replaces the fail-open EnrichmentLayerConfigResolver: unresolvable policy fails CLOSED.
    // plan-project-onboarding.md Phase 4: the project tier sits in front of the container resolver. ALWAYS wired
    // (read-only), whatever PROJECTS_ENABLED says: the flag gates writes/UI/runtime composition, never the privacy tier.
    containerIndexingPolicyResolver: new ProjectAwarePolicyResolver({
      base: containerIndexingPolicyStore,
      lookup: projectPolicyLookup,
      projectSources: PROJECT_CAPABLE_SOURCES,
      onLookupFailure: createProjectPolicyLookupFailureRecorder(metrics.getMeter("@knowhow/projects")),
    }),
    onLlmSkipped: createLlmSkippedRecorder(metrics.getMeter("@knowhow/indexing")),
    codeParser,
    codeAnalysisConfig: { ingestTimeoutMicros: codeAnalysisConfig.ingestTimeoutMicros },
    // Ingest dedup: shadow counts and always writes, enforce skips unchanged documents. Absent unless
    // INDEXING_SKIP_UNCHANGED is shadow or true (no lookup, no fingerprint, NULL stamp).
    ...buildDedupDeps(indexingConfig, {
      store: pgDocumentStore,
      chunkerId: `default:${JSON.stringify(buildChunkerOverrides(indexingConfig))}`,
      meter: metrics.getMeter("@knowhow/indexing"),
    }),
  });

  // d.7b — Layer 3's RAPTOR batch job (docs/plans/plan-phase-5.md "Layer 3 —
  // RAPTOR summaries"; spec-modules.md "Background work"): indexing/'s OWN
  // loop, wired here rather than folded into d.7 above since it is a
  // background job, not part of the per-document ingest path — reuses the
  // SAME (pool map, TenantResolver) pair as every other indexing/ Postgres
  // adapter (architecture rule 5). `embedder` genuinely IS still the SAME
  // instance already constructed at d.6. `enricher` is now the
  // indexing-scoped `indexingEnricher` instance constructed just above d.6
  // (docs/plans/plan-feihoa-indexing-provider.md Phase 5; ADR 0008), NOT the
  // general `enricher` from d.5 — `summarizeCluster` is simply a new
  // consumer of that already-wired indexing-scoped `Enricher` ->
  // `InstrumentedChatModel` path, same as `enrichChunk`/`extractPropositions`.
  const raptorStore = new PgRaptorStore(pools, tenantResolver);
  const clusterEngine = new UmapGmmClusterEngine({
    membershipThreshold: indexingConfig.raptor.membershipThreshold,
    globalNNeighbors: indexingConfig.raptor.globalNNeighbors,
    localNNeighbors: indexingConfig.raptor.localNNeighbors,
  });
  // plan-workstream-4 3a (O2) — run/failure visibility for the
  // batch job. Declared before `new BuildRaptorTree` because
  // `onClusterFailure` is a constructor dep; no scheduler change.
  const raptorJobVisibility = createRaptorJobVisibility({
    // eslint-disable-next-line no-console
    info: (message) => console.info(message),
    // eslint-disable-next-line no-console
    warn: (message) => console.warn(message),
    // eslint-disable-next-line no-console
    error: (message) => console.error(message),
  },
  undefined,
  (() => {
    // Same meter name as `indexingMeter` below (declared later in main()).
    const raptorMeter = metrics.getMeter("@knowhow/indexing");
    const runCounter = raptorMeter.createCounter("indexing_raptor_run_total", {
      description:
        "RAPTOR tenant runs by outcome (ok|partial|emptied|malformed|rejected). emptied = every cluster failed after the tenant's summaries were cleared; rejected = execute threw",
    });
    const durationHistogram = raptorMeter.createHistogram("indexing_raptor_run_duration_ms", {
      unit: "ms",
      description:
        "Wall time of a completed RAPTOR tenant run — the window during which search sees a partial or empty summary set",
    });
    const lastSuccessGauge = raptorMeter.createGauge("indexing_raptor_last_success_timestamp_seconds", {
      unit: "s",
      description:
        "Epoch seconds when a tenant's RAPTOR run last finished without emptying the set. Alert on now() - value > 2 × INDEXING_RAPTOR_INTERVAL_MS: absence of log lines cannot alert on a job that never ran",
    });
    return {
      recordRun: (tenantID: string, outcome: string, durationMs: number | undefined) => {
        runCounter.add(1, { outcome, "knowhow.tenant_id": tenantID });
        if (durationMs !== undefined) {
          durationHistogram.record(durationMs, { "knowhow.tenant_id": tenantID });
        }
      },
      recordSuccess: (tenantID: string, epochSeconds: number) =>
        lastSuccessGauge.record(epochSeconds, { "knowhow.tenant_id": tenantID }),
    };
  })());
  const buildRaptorTree = new BuildRaptorTree({
    raptorStore,
    clusterEngine,
    enricher: indexingEnricher,
    embedder,
    onClusterFailure: raptorJobVisibility.onClusterFailure,
  });

  // Only started when at least one tenant is configured for RAPTOR
  // (`INDEXING_RAPTOR_TENANT_IDS`) — mirrors d.8 below's
  // "only start the connector scheduler if something is actually
  // configured" convention; with nothing configured (every dev/test
  // environment's default), no real timer is left running.
  if (indexingConfig.raptor.enabled) {
    const raptorScheduler = new RaptorScheduler({
      intervalMs: indexingConfig.raptor.intervalMs,
      tenantIds: indexingConfig.raptor.tenantIds,
      buildRaptorTree: raptorJobVisibility.wrap(buildRaptorTree),
      onTenantError: raptorJobVisibility.onTenantError,
    });
    raptorScheduler.start();
  }

  // d.8 — connectors/runtime/ + the five connector plugins
  // (docs/plans/plan-phase-3.md "Cross-module wiring (composition-root
  // additions)"). Per rule 5, everything below is injected here — the
  // runtime never imports a concrete connector; the composition root builds
  // the registry and hands it in.

  // Only ENABLED sources' instances feed the automatic scheduler
  // (toRuntimeInstanceConfigs filters on `enabled`; see connectors.config.ts).
  const runtimeInstances = toRuntimeInstanceConfigs(connectorsConfig);

  // projects/ Phase 3: DB-backed project sources composed with the env ones (env wins). PROJECTS_ENABLED off (the
  // default) hands the runtime the env source and env code resolver untouched, so behaviour is byte-identical.
  const envContainerClaims = toEnvContainerClaims(connectorsConfig);
  const githubMetrics = createGithubMetrics(metrics.getMeter("@knowhow/projects"));
  // One protector serves the pasted GitHub token and Phase 8's credentials (same key); undefined with every key feature off.
  const projectsProtector = composeProjectsProtector({ github: projectsGithubConfig, credentialed: projectsCredentialedConfig }, githubMetrics.secrets);
  const confluenceGuard = projectsCredentialedConfig.enabled ? createConfluenceGuard({ allowPrivateNetwork: projectsCredentialedConfig.confluenceAllowPrivateNetwork }) : undefined;
  const projectsCredentialed = composeProjectsCredentialed({
    config: projectsCredentialedConfig,
    protector: projectsProtector,
    projectStore: new PgProjectStore({ pools, tenantResolver }),
    probes: {
      slack: (channelId, token) => probeSlackChannel(channelId, token),
      github: (repo, token) => probeGitHubRepository(repo, token),
      ...(confluenceGuard
        ? {
            confluence: {
              isAllowedHost: confluenceGuard.isAllowedHost,
              probe: ({ baseUrl, email, mode, containerKey }, token) =>
                probeConfluenceContainer(
                  { baseUrl, ...(email !== undefined ? { email } : {}), container: mode === "space" ? { containerKey, mode } : { containerKey, mode, rootPageId: containerKey } },
                  token,
                  confluenceGuard.guardedFetch,
                ),
            },
          }
        : {}),
    },
  });
  const projectsGithub = composeProjectsGithub({
    protector: projectsProtector,
    config: projectsGithubConfig,
    pools,
    tenantResolver,
    projectStore: new PgProjectStore({ pools, tenantResolver }),
    isValidGlob: isValidGlobPattern,
    githubMetrics: githubMetrics.github,
    secretMetrics: githubMetrics.secrets,
    mirrorMetrics: githubMetrics.mirror,
  });
  const projectsSupportedSources: ReadonlySet<string> = new Set(["code", ...(projectsCredentialed?.descriptors.keys() ?? [])]);
  const projectsRuntime = composeProjectsRuntime({
    github: projectsGithub && { mirror: projectsGithub.mirror, board: projectsGithub.board },
    config: projectsConfig,
    envSource: new StaticConnectorInstanceSource(runtimeInstances),
    envCodeResolver: new StaticCodeContainerResolver(toCodeInstanceConfigs(connectorsConfig.code.instances)),
    envClaims: () => envContainerClaims,
    supportedSources: projectsSupportedSources,
    envSlackResolver: staticSlackInstanceResolver(toSlackInstanceConfigs(connectorsConfig.slack.instances)),
    envConfluenceResolver: staticConfluenceInstanceResolver(toConfluenceInstanceConfigs(connectorsConfig.confluence.instances)),
    envGitHubResolver: staticGitHubInstanceResolver(toGitHubInstanceConfigs(connectorsConfig.github.instances)),
    credentialOpener: projectsCredentialed?.credentialOpener,
    store: new PgProjectStore({ pools, tenantResolver }),
    tenants: new PgProjectTenantIds(pools),
    allowedRoots: allowedRootsFor(codeRootsConfig),
    realpath,
    now: () => Date.now(),
    metrics: createProjectsRuntimeMetrics(metrics.getMeter("@knowhow/projects")),
    // eslint-disable-next-line no-console
    warn: (event, fields) => console.warn(`projects: ${event}`, fields),
  });
  // The connector REGISTRY — source name -> Connector implementation
  // (spec-connectors.md's microkernel/plugin pattern; the "one registration
  // line" per connector the extension test refers to). Always constructed
  // for all five sources regardless of `enabled` — a disabled source's
  // instances are still validated and its Connector still built, so
  // `TriggerFullSync` can still reach it deliberately (see
  // connectors.config.ts's "Why `enabled` is kept").
  const connectorRegistry: ConnectorRegistry = new Map<string, Connector>([
    ["confluence", (projectsRuntime.confluenceResolver && confluenceGuard
        ? new ConfluenceConnector(projectsRuntime.confluenceResolver, undefined, confluenceGuard.guardedFetch)
        : new ConfluenceConnector(toConfluenceInstanceConfigs(connectorsConfig.confluence.instances)))],
    ["slack", new SlackConnector(projectsRuntime.slackResolver ?? toSlackInstanceConfigs(connectorsConfig.slack.instances))],
    ["github", new GitHubConnector(projectsRuntime.githubResolver ?? toGitHubInstanceConfigs(connectorsConfig.github.instances))],
    ["code", new CodeConnector(projectsRuntime.codeResolver, undefined, meter)],
    ["notion", new NotionConnector(toNotionInstanceConfigs(connectorsConfig.notion.instances), undefined, undefined, metrics.getMeter("@knowhow/connectors-notion"))],
  ]);

  // The sync-state Postgres adapter (connector_sync_state, RLS) — same
  // (pool map, TenantResolver) constructor convention as every other
  // module's own Postgres adapter (architecture rule 5).
  const syncStateStore: SyncStateStore = new PgSyncStateStore(pools, tenantResolver);

  // Per-document status Postgres adapter (connector_document_status, RLS) —
  // docs/specs/spec-manage-confluence-index.md Decision 2;
  // docs/plans/plan-manage-confluence-index.md WP2. Same constructor
  // convention as syncStateStore above. Written on every Confluence
  // delivery attempt `SyncContainer` makes (gated `source === "confluence"`
  // inside that use case, not here) — every source's sync shares this one
  // instance, mirroring syncStateStore's own "one instance, shared across
  // every SyncContainer call" convention below.
  const documentStatusStore: DocumentStatusStore = new PgDocumentStatusStore(pools, tenantResolver);


  // The proactive backfill-page-rate throttle (docs/plans/plan-phase-3.md
  // "Scheduler as a swappable adapter" — "the budget stays per-container
  // even inside a source-level sweep"). ONE instance, shared across every
  // `SyncContainer` call this process makes (via `connectorRuntimeDeps`
  // below, itself shared by `RunDueSyncs`/`TriggerFullSync`), so its rolling
  // per-`(tenant, instance, container)` windows persist across scheduler
  // ticks for the life of this process — not reconstructed per tick.
  const backfillThrottle: BackfillThrottle = new InMemoryBackfillThrottle();

  const connectorRuntimeDeps = {
    connectorRegistry,
    syncStateStore,
    documentIngest,
    documentStatusStore,
    tenantResolver,
    // Env + DB-backed project sources (projects/ Phase 3); the env set alone when PROJECTS_ENABLED is off.
    instanceSource: projectsRuntime.instanceSource,
    fallbackInstances: runtimeInstances,
    clock: SYSTEM_CLOCK,
    randomSource: SYSTEM_RANDOM_SOURCE,
    backfillThrottle,
    ...(syncActivity ? { syncActivity } : {}),
    metrics: createSyncMetrics(metrics.getMeter("@knowhow/connectors-runtime")),
  };

  // RunDueSyncs — the scheduler's autonomous tick (both cadences: per-
  // container fetch, per-source sweep). Its only caller is the
  // IntervalScheduler adapter below.
  const runDueSyncs = new RunDueSyncs(connectorRuntimeDeps);

  // TriggerFullSync has no in-process caller yet; construct it so the shared deps wiring stays asserted (main.test.ts).
  new TriggerFullSync(connectorRuntimeDeps);

  // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
  // health.md WP5) — RetryConnectorSync constructs its own internal
  // SyncContainer from the SAME connectorRuntimeDeps bag `RunDueSyncs`/
  // `TriggerFullSync` above already share (this file's own d.8 comment: "one
  // instance, shared across every SyncContainer call this process makes").
  // ClearConnectorQuarantine reuses the SAME `syncStateStore` instance too —
  // no second PgSyncStateStore, mirroring ListConnectorHealth's own reuse
  // note below. Both are constructed here (not lazily inside the accounts
  // wiring block) so they share the exact singleton instances every other
  // connectors/runtime consumer in this process uses.
  const retryConnectorSync = new RetryConnectorSync(connectorRuntimeDeps);
  const clearConnectorQuarantine = new ClearConnectorQuarantine({ syncStateStore });

  // The MVP interval-loop scheduler adapter (spec-connectors.md "Scheduler
  // as a swappable adapter"). Only started when at least one source has at
  // least one ENABLED, configured instance — with nothing configured
  // (every dev/test environment's default), there is nothing to schedule,
  // so no real timer is left running.
  if (runtimeInstances.length > 0) {
    // Counts scheduler-tick-level failures specifically — i.e. `RunDueSyncs`
    // itself throwing, which stops sync system-wide across every tenant and
    // source — distinct from a single connector/container's own sync
    // failure (already tracked per-source via `connector_sync_state`,
    // spec-connector-health.md). Without this, a dead scheduler is
    // indistinguishable from "every source happens to be failing" without
    // grepping logs.
    const schedulerTickFailures = meter.createCounter("knowhow.connectors_runtime.scheduler_tick_failures_total", {
      description: "RunDueSyncs invocations that threw before completing a scheduler tick.",
      unit: "{failure}",
    });
    const scheduler = new IntervalScheduler({
      intervalMs: connectorsConfig.runtime.schedulerTickIntervalMs,
      runDueSyncs: () => runDueSyncs.execute(),
      onTickError: (error: unknown) => {
        schedulerTickFailures.add(1);
        // eslint-disable-next-line no-console
        console.error("connectors/runtime: scheduler tick failed", error);
      },
    });
    scheduler.start();
  }

  // d.8b — connectors/webhook/'s composition
  // (plan-deliver-webhook-connector.md Phase 4; spec-webhook-connector.md
  // "Rollout & operability"/"Observability"). Depends on d.8's
  // connectorsConfig.runtime.schedulerTickIntervalMs (the drain loop's
  // cadence is owned by connectors/runtime, not connectors/webhook — rule
  // 13, "its config lives with its owner") and reuses the SAME
  // tenantResolver/pools instances every adapter above already uses — no
  // second pool map, no second scheduler config namespace.

  // identity/'s SECOND IdentityResolver instance (webhook_token) — wired
  // independently of d.2's apiKeyResolver: mcp-server/'s transport keeps
  // using apiKeyResolver only; the webhook receiver below is the only
  // consumer of this one. Pinned to the SAME default pool as d.2 (identity/
  // resolution must work before any tenant context exists, never a
  // per-tenant one) and the SAME tenantResolver instance from d.1.
  const webhookTokenStore = new PgWebhookTokenStore(pools.default, identityResolutionRoleFallback);
  const webhookTokenResolver: IdentityResolver = new WebhookTokenResolver(webhookTokenStore, tenantResolver);

  // connectors/webhook's own webhook_container persistence — pinned to the
  // SAME default pool (that module's own adapter header comment: "pinned to
  // the composition root's one default pool rather than db_target-routed").
  const webhookContainerStore = new PgWebhookContainerStore(pools.default);

  // The management-plane side of Phase 1a/2 (spec-webhook-connector.md
  // "Where it fits"): identity/'s token trio + connectors/webhook's
  // WebhookContainerAdmin, both pinned to the SAME default pool as every
  // other identity/webhook adapter above — accounts/app's six thin wrappers
  // (wired into accountsServerDeps below, d.13) are the only consumers of
  // these instances.
  // plan-agent-notes.md Phase 2 — agent-key management ports, same default pool.
  const agentKeyIssuer = new PgAgentKeyIssuer(pools.default, agentNotesConfig.keyTtlDays * 24 * 60 * 60 * 1000);
  const agentKeyLister = new PgAgentKeyLister(pools.default);
  const agentKeyRevoker = new PgAgentKeyRevoker(pools.default);
  const webhookTokenIssuer = new PgWebhookTokenIssuer(pools.default);
  const webhookTokenLister = new PgWebhookTokenLister(pools.default);
  const webhookTokenRevoker = new PgWebhookTokenRevoker(pools.default);

  // plan-webhook-completion.md Phase 2 — HMAC signature verification. A
  // deployment-wide, un-rotatable AES-256-GCM key — shared by WebhookContainerAdminService's create/
  // update use cases (.encrypt, below) and ReceiveWebhook's request path
  // (.decrypt, below), one instance, never re-constructed per call.
  const webhookSigningSecretCipher = new WebhookSigningSecretCipher({ key: connectorsWebhookConfig.signingEncryptionKey });
  const webhookContainerAdmin = new WebhookContainerAdminService({
    webhookContainerStore,
    signingSecretCipher: webhookSigningSecretCipher,
    reservedContainerRefs: [agentNotesSourcedPushSource.containerRef],
  });

  // Phase 1b's push-inbox store — the SAME tenant pool map + tenantResolver
  // d.8's syncStateStore above already uses, never a second pool map.
  // IngestPushEvent is the one write ReceiveWebhook's request path performs
  // (rule 12: treated like a remote call — a failure here means no 202,
  // nothing partially committed to roll back).
  const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
  const ingestPushEvent = new IngestPushEvent({ pushInboxStore });

  // plan-agent-notes.md Phase 3 — the runtime side of agent-notes. UNCONDITIONAL (not behind AGENT_NOTES_ENABLED):
  // the sourced-source registration, the parked purge and the reserved-ref defaults must keep working with the
  // flag off so already-queued notes drain and parked rows still age out. Only the listener below is gated.
  // purgeParked/listPendingContainerRefs are cross-tenant and run on pushInboxStore's existing elevated role.
  const agentNotesTelemetry = createAgentNotesTelemetry(metrics.getMeter("@knowhow/agent-notes"));
  // connectors_push_rejected_total{source,reason}: closed enums (registered source or `unknown`; 4 reasons), seeded at 0. A rejected push was only an exception before.
  const connectorsPushRejectedCounter = metrics.getMeter("@knowhow/connectors-webhook").createCounter("connectors_push_rejected_total", {
    description: "Sourced push events rejected at ingest, by registered source (unknown if unregistered) and reason",
  });
  for (const source of [agentNotesSourcedPushSource.source, "unknown"]) {
    for (const reason of ["unregistered_source", "container_mismatch", "scopes_rejected", "visibility_missing", "group_invalid"]) connectorsPushRejectedCounter.add(0, { source, reason });
  }
  const ingestSourcedPushEvent = new IngestSourcedPushEvent({
    pushInboxStore,
    sources: [agentNotesPushSource],
    onRejected: (source, reason) => {
      connectorsPushRejectedCounter.add(1, { source, reason });
      // eslint-disable-next-line no-console
      console.warn("push_inbox.rejected", { source, reason });
    },
  });
  const agentNotesInboxStatus = new PushInboxStatusReader({
    pushInboxStore,
    source: agentNotesSourcedPushSource.source,
    containerRef: agentNotesSourcedPushSource.containerRef,
    clock: SYSTEM_CLOCK,
  });
  const purgeParkedPushEvents = new PurgeParkedPushEvents({
    pushInboxStore,
    clock: SYSTEM_CLOCK,
    policies: [{ source: agentNotesSourcedPushSource.source, maxAgeMs: PARKED_PUSH_RETENTION_MS }],
    onPurged: agentNotesTelemetry.parkedPurged,
    onPurgeFailed: agentNotesTelemetry.parkedPurgeFailed,
  });
  const agentNotesDocumentCatalog = new PgDocumentCatalog(pools, tenantResolver);
  // Read-side visibility counters, zero-initialised; mcp-server (search/fetch/related) and wiki (wiki/export/admin) report once per request via plain callbacks.
  // memory_viewer_missing_total counts only alertable failures (a member credential without a member id, a rejected wire viewer);
  // an expected org-only read is the viewer_kind="none" series of memory_visibility_reads_total, not a "missing" viewer.
  const memoryInstruments = createMemoryVisibilityInstruments(metrics.getMeter("@knowhow/search"));
  const memoryToolInstruments = createMemoryToolInstruments(metrics.getMeter("@knowhow/mcp-server"));
  const onMemoryVisibilityRead = (surface: (typeof MEMORY_SURFACES)[number], viewerKind: (typeof MEMORY_VIEWER_KINDS)[number]): void => {
    memoryInstruments.reads.add(1, { surface, viewer_kind: viewerKind });
  };
  // rls_backstop is a constant false: the RLS second variable is not shipped (spec-shared-memory.md finding 9).
  registerAgentNotesConfigInfo(metrics.getMeter("@knowhow/agent-notes"), { rlsBackstop: false, mcpWriteEnabled: agentNotesConfig.mcpWriteEnabled, viewerMode: "member_id", defaultTtlSet: agentNotesConfig.defaultTtlDays !== undefined });
  // Effective Phase 3 lifecycle config in one line (no tenant ids, no secrets); the default TTL is reported as none|set, never the number.
  // eslint-disable-next-line no-console
  console.info("agent_notes.lifecycle_config", { expiryEnabled: agentNotesConfig.enabled && agentNotesConfig.expiryEnabled, intervalMs: agentNotesConfig.expiryIntervalMs, batch: agentNotesConfig.expiryBatch, defaultTtlDays: agentNotesConfig.defaultTtlDays === undefined ? "none" : agentNotesConfig.defaultTtlDays, forgetAllEnabled: agentNotesConfig.enabled });
  // eslint-disable-next-line no-console
  console.info("agent-notes: config", { rls_backstop: "off", viewer_mode: "member_id", mcp_write_enabled: agentNotesConfig.mcpWriteEnabled ? "on" : "off", expiry_scheduler: schedulerInfoState(agentNotesConfig), memory_tools_registered: agentNotesConfig.mcpWriteEnabled ? "yes" : "no", agent_key_on_mcp: agentNotesConfig.mcpWriteEnabled ? "yes" : "no" });
  const agentNotesTenantLister = new PgTenantLister(pools.default);
  registerAgentNotesGauges(metrics.getMeter("@knowhow/agent-notes"), {
    sampleInbox: async () => {
      // One summarizeBySource per tenant
      // yields both pending and oldest instead of two queries.
      const refs = (await pushInboxStore.listPendingContainerRefs()).filter((r) => r.containerRef === agentNotesSourcedPushSource.containerRef);
      return Promise.all(
        refs.map(async (r) => {
          const { pending, oldestReceivedAt } = await pushInboxStore.summarizeBySource(r.tenantId, agentNotesSourcedPushSource.source);
          return {
            tenantId: r.tenantId,
            pending,
            oldestAgeSeconds: oldestReceivedAt === null ? 0 : Math.max(0, (Date.now() - new Date(oldestReceivedAt).getTime()) / 1000),
          };
        }),
      );
    },
    onSampleFailed: agentNotesTelemetry.gaugeSampleFailed,
    expiredBacklog: async (tenantId) => {
      // One writer-side page, oldest first: the count is capped at EXPIRED_BACKLOG_CAP and the first row gives the oldest age.
      const page = await agentNotesDocumentCatalog.listExpired(tenantId, agentNotesSourcedPushSource.source, { now: new Date().toISOString(), limit: EXPIRED_BACKLOG_CAP });
      const first = page.items[0];
      return { count: page.items.length, oldestAgeSeconds: first === undefined ? 0 : Math.max(0, (Date.now() - new Date(first.expiresAt).getTime()) / 1000) };
    },
    listTenantIds: async () => (await agentNotesTenantLister.listCreatedBefore(new Date())).map((t) => t.id),
    noteCount: async (tenantId) => {
      // writer side (class W): every visibility, split in one grouped query
      return agentNotesDocumentCatalog.countByVisibility(tenantId, agentNotesSourcedPushSource.source);
    },
  });

  // plan-webhook-completion.md Phase 3/4 — the manifest-reconciliation
  // store, the SAME tenant pool map + tenantResolver pushInboxStore above
  // already uses. Phase 3 constructed this only so
  // GetWebhookContainerHealth's reconciliationQuarantinedCount field (below)
  // had a real read to compose; Phase 4 (this stage) is the first live
  // caller of its mutating methods, via enqueueManifestReconciliation below
  // and DeliverManifestReconciliations further down — the SAME instance,
  // never a second PgManifestReconciliationStore.
  const manifestReconciliationStore = new PgManifestReconciliationStore(pools, tenantResolver);

  // plan-webhook-completion.md Phase 4 — the narrow enqueue port
  // ReceiveWebhook's manifest-envelope path calls directly (the ONLY door
  // connectors/webhook gets into Phase 3's kernel — rule 11).
  const enqueueManifestReconciliation = new EnqueueManifestReconciliation({ manifestReconciliationStore });

  // The health-surface read (spec "Durable inbox") — composes
  // webhookContainerStore's own health fields with a live parked-count read
  // from pushInboxStore and a live reconciliation-quarantined-count read
  // from manifestReconciliationStore, the SAME instances every other
  // webhook adapter above already uses.
  const getWebhookContainerHealth = new GetWebhookContainerHealth({ webhookContainerStore, pushInboxStore, manifestReconciliationStore });

  // connectors/webhook/'s own meter (spec "Observability") — mirrors EXACTLY
  // how d.2b's licensing wiring creates its own meter/counters and passes
  // them in as plain callbacks: this module never imports
  // @opentelemetry/api itself, so every metric it can emit is created HERE.
  // Created before `receiveWebhook` below (moved up from its original
  // position) so the batch-rejection counter can be wired straight into its
  // deps rather than patched on afterward.
  const connectorsWebhookMeter = metrics.getMeter("@knowhow/connectors-webhook");
  const connectorsWebhookRequestsCounter = connectorsWebhookMeter.createCounter("connectors_webhook_requests_total", {
    description: "connectors/webhook receiver requests, labeled by response-code class (spec's Response-codes table)",
  });
  const connectorsWebhookRateLimitedCounter = connectorsWebhookMeter.createCounter("connectors_webhook_rate_limited_total", {
    description: "connectors/webhook receiver 429s, labeled by a hashed (never raw) token reference",
  });
  const connectorsWebhookInboxDrainLagHistogram = connectorsWebhookMeter.createHistogram(
    "connectors_webhook_inbox_drain_lag_seconds",
    {
      description: "age of the oldest not-yet-delivered connector_push_inbox row, labeled by source (never tenant/container: unbounded), sampled each drain tick",
      unit: "s",
      advice: { explicitBucketBoundaries: [1, 5, 15, 60, 300, 900, 3600] },
    },
  );
  const connectorsWebhookInboxParkedCounter = connectorsWebhookMeter.createCounter("connectors_webhook_inbox_parked_total", {
    description: "connector_push_inbox rows parked, labeled by reason (failures_ceiling: indexing keeps failing; scopes_rejected: delivery-time scopes check, never retried; visibility_missing: delivery-time visibility/owner check, never retried)",
  });
  const connectorsPushDeliverLagHistogram = createDeliverLagHistogram(connectorsWebhookMeter);
  const onPushDeleteDelivered = createDeleteDeliveredInstruments(connectorsWebhookMeter);
  const connectorsPushDeliveryTimeoutsCounter = connectorsWebhookMeter.createCounter("connectors_push_delivery_timeouts_total", {
    description: "sourced push rows whose per-row ingest timeout fired (hung embedding/LLM/AGE), labeled by source",
  });
  const connectorsPushDeliveriesCounter = connectorsWebhookMeter.createCounter("connectors_push_deliveries_total", {
    description: "push-inbox row delivery attempts, labeled by source (webhook|agent-notes) and outcome (delivered|retried|parked)",
  });
  // The inbox metrics are labeled by source only; the reserved agent-notes container ref maps to its source, every other ref is a webhook container.
  const pushSourceOf = (containerRef: string): string =>
    containerRef === agentNotesSourcedPushSource.containerRef ? agentNotesSourcedPushSource.source : "webhook";
  // Seed so "absent" and "zero" differ on dashboards.
  for (const source of ["webhook", agentNotesSourcedPushSource.source]) {
    connectorsPushDeliveryTimeoutsCounter.add(0, { source });
    for (const outcome of ["delivered", "retried", "parked"]) connectorsPushDeliveriesCounter.add(0, { source, outcome });
    for (const reason of ["failures_ceiling", "scopes_rejected", "group_invalid"]) connectorsWebhookInboxParkedCounter.add(0, { source, reason });
  }
  // Phase 1 (batch payloads) — plan-webhook-completion.md.
  const connectorsWebhookBatchRejectedCounter = connectorsWebhookMeter.createCounter("connectors_webhook_batch_rejected_total", {
    description: "connectors/webhook batch-body rejections, labeled by reason (empty_batch|batch_too_large|item_mapping_failed)",
  });
  // Phase 2 (HMAC signature verification) — plan-webhook-completion.md.
  const connectorsWebhookSignatureFailuresCounter = connectorsWebhookMeter.createCounter("connectors_webhook_signature_failures_total", {
    description: "connectors/webhook HMAC signature verification failures, labeled by reason (signature_missing|signature_invalid|signature_stale)",
  });
  // Phase 4 (manifest reconciliation, request path) — plan-webhook-completion.md.
  const connectorsWebhookManifestRejectedCounter = connectorsWebhookMeter.createCounter("connectors_webhook_manifest_rejected_total", {
    description:
      "connectors/webhook manifest-body rejections, labeled by reason (full_sync_not_enabled|invalid_manifest_shape|manifest_too_large|item_mapping_failed)",
  });
  // Phase 4 (manifest reconciliation, background drain loop) — plan-webhook-completion.md Phase 3's own metrics spec, first read/emitted by this phase.
  const connectorsWebhookManifestReconciliationTotal = connectorsWebhookMeter.createCounter("connectors_webhook_manifest_reconciliation_total", {
    description: "connectors/webhook manifest reconciliation outcomes, labeled by outcome (done|quarantined|discarded)",
  });
  const connectorsWebhookManifestDeletesCounter = connectorsWebhookMeter.createCounter("connectors_webhook_manifest_deletes_total", {
    description: "connectors/webhook manifest reconciliation total delete volume across all tenants/containers (unlabeled — a dashboard/trend signal)",
  });
  const connectorsWebhookManifestReconciliationLagHistogram = connectorsWebhookMeter.createHistogram(
    "connectors_webhook_manifest_reconciliation_lag_seconds",
    { description: "age of the oldest still-pending, non-quarantined connector_manifest_reconciliation row per (tenant, container), sampled each tick" },
  );

  const receiveWebhook = new ReceiveWebhook({
    identityResolver: webhookTokenResolver,
    webhookContainerStore,
    ingestPushEvent,
    clock: SYSTEM_CLOCK,
    batch: connectorsWebhookConfig.batch,
    onBatchRejected: (reason) => {
      connectorsWebhookBatchRejectedCounter.add(1, { reason });
    },
    signingSecretCipher: webhookSigningSecretCipher,
    onSignatureFailure: (reason) => {
      connectorsWebhookSignatureFailuresCounter.add(1, { reason });
    },
    enqueueManifestReconciliation,
    manifest: connectorsWebhookConfig.manifest,
    onManifestRejected: (reason) => {
      connectorsWebhookManifestRejectedCounter.add(1, { reason });
    },
  });

  const webhookReceiverDeps: WebhookReceiverDeps = {
    receiveWebhook,
    rateLimiter: new TokenBucketRateLimiter({
      capacity: connectorsWebhookConfig.rateLimit.capacity,
      refillPerSecond: connectorsWebhookConfig.rateLimit.refillPerSecond,
    }),
    metrics: {
      recordRequest: (responseCodeClass: number) => {
        connectorsWebhookRequestsCounter.add(1, { response_code: String(responseCodeClass) });
      },
      recordRateLimited: (tokenReference: string) => {
        connectorsWebhookRateLimitedCounter.add(1, { token: tokenReference });
      },
    },
  };

  // DeliverPushEvents (Phase 1b) — the drain loop. Reuses the SAME
  // documentIngest instance d.7 already constructed for the poll path
  // (never a second DocumentIngestService), the SAME pushInboxStore just
  // constructed above, and the SAME SYSTEM_CLOCK/SYSTEM_RANDOM_SOURCE
  // already imported for d.8's connectorRuntimeDeps.
  //
  // resolveContextDefaults re-resolves scopes/trustTier/sensitivity from the
  // CURRENT webhook_container row at delivery time (spec "Durable inbox": "a
  // config fix applies to queued events too"), through
  // webhookContainerStore.findById — a tenant-scoped port (rule 11's RLS;
  // webhook_container's PRIMARY KEY is (tenant_id, id)).
  // DeliverPushEventsDeps.resolveContextDefaults is frozen to take ONLY
  // containerRef (plan-deliver-webhook-connector.md Phase 1b's Handoff), so
  // this closure re-derives the owning tenantId via
  // PushInboxStore.listPendingContainerRefs — the SAME port
  // DeliverPushEvents itself already calls once per tick — rather than
  // reaching past connectors/webhook's own port into its table directly
  // (which would violate rule 11). This is a real extra round trip per
  // container per tick, not a stub; flagged in this phase's delivery report
  // as a signature-shape gap worth revisiting in Phase 1b (ideally
  // resolveContextDefaults would carry tenantId already, since
  // PendingContainerRef has it and DeliverPushEvents already discards it
  // before calling this callback). Built via a top-level factory (below
  // main()) rather than an inline closure so its own branching doesn't
  // count against main()'s cognitive complexity (SonarQube S3776).
  // The reserved `agent-notes` ref is dispatched to the module's defaults first; every other ref is the webhook lookup, unchanged.
  const resolveWebhookContextDefaults = withAgentNotesContextDefaults(makeResolveWebhookContextDefaults(pushInboxStore, webhookContainerStore));

  const deliverPushEvents = new DeliverPushEvents({
    pushInboxStore,
    documentIngest,
    resolveContextDefaults: resolveWebhookContextDefaults,
    clock: SYSTEM_CLOCK,
    randomSource: SYSTEM_RANDOM_SOURCE,
    onInboxDrainTick: (ageSeconds, _tenantId, containerRef) => {
      connectorsWebhookInboxDrainLagHistogram.record(ageSeconds, { source: pushSourceOf(containerRef) });
    },
    onRowParked: (tenantId, containerRef, reason) => {
      connectorsWebhookInboxParkedCounter.add(1, { source: pushSourceOf(containerRef), reason });
      if (containerRef === agentNotesSourcedPushSource.containerRef) {
        // eslint-disable-next-line no-console
        console.warn("agent-notes: a note was parked; its author sees state=parked", { tenantId, reason });
      }
    },
    sourcedSources: [agentNotesPushSource],
    purgeParked: purgeParkedPushEvents,
    onDeliverLag: (seconds, source, visibility) => connectorsPushDeliverLagHistogram.record(seconds, { source, visibility }),
    onDeleteDelivered: onPushDeleteDelivered,
    onTickCapped: () => agentNotesTelemetry.tickCapped(),
    onDeliveryTimeout: (source) => connectorsPushDeliveryTimeoutsCounter.add(1, { source }),
    onDeliveryOutcome: (source, outcome) => connectorsPushDeliveriesCounter.add(1, { source, outcome }),
    // Health-surface bridge (spec "Durable inbox") — the composition-root
    // wiring connectors/runtime's own doc comment on these two callbacks
    // names as the reason they're plain callbacks rather than a direct
    // cross-module call (architecture rule 7: connectors/runtime must not
    // import connectors/webhook). DeliverPushEvents AWAITS these (see its
    // own doc comment) so "row gone" and "bookkeeping committed" are one
    // atomic-from-the-caller's-perspective step — the returned promise here
    // must therefore never REJECT (a rejection would incorrectly make
    // `deliverOne` treat an already-succeeded delivery as a failure), only
    // resolve, however long the underlying write takes. Errors are still
    // caught and logged rather than thrown — a bookkeeping failure must
    // never abort a drain tick already past the row's own delete/reschedule
    // — `webhookContainerStore.recordDelivered`/`recordDeliveryError` are
    // internally best-effort no-ops on a miss, but a genuine DB error is
    // still possible, hence the explicit catch.
    onDeliverySucceeded: (tenantId, containerRef, at) => {
      return webhookContainerStore.recordDelivered(tenantId, containerRef, at).catch((cause: unknown) => {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: recordDelivered failed (delivery already committed)", cause);
      });
    },
    onDeliveryError: (tenantId, containerRef, error, at) => {
      return webhookContainerStore.recordDeliveryError(tenantId, containerRef, error, at).catch((cause: unknown) => {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: recordDeliveryError failed", cause);
      });
    },
  });

  // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
  // health.md WP6) — RedeliverParkedEvents reuses the SAME `pushInboxStore`/
  // `deliverPushEvents` instances just constructed above (this suite's own
  // "one instance, shared across every consumer this process makes"
  // convention, mirroring d.8's `retryConnectorSync`/`clearConnectorQuarantine`
  // reuse note) — never a second PushInboxStore/DeliverPushEvents.
  const redeliverParkedEvents = new RedeliverParkedEvents({ pushInboxStore, deliverPushEvents, webhookContainerStore, clock: SYSTEM_CLOCK });

  // The drain-loop scheduler — a NEW IntervalScheduler instance (mirrors
  // d.2b's weekly-license-refresh job and d.15's reconciliation job: one
  // scheduler instance per job, reusing connectors/runtime's own adapter
  // class, never a second scheduling mechanism). Started UNCONDITIONALLY,
  // regardless of connectorsWebhookConfig.enabled — spec "Rollout &
  // operability": "DeliverPushEvents ... is unaffected by this flag ... so
  // disabling intake never strands already-acked events." Ticks at
  // connectorsConfig.runtime.schedulerTickIntervalMs, the SAME cadence d.8's
  // own poll-path scheduler above uses (rule 13: this cadence is owned by
  // connectors/runtime, not connectors/webhook).
  const deliverPushEventsScheduler = new IntervalScheduler({
    intervalMs: connectorsConfig.runtime.schedulerTickIntervalMs,
    runDueSyncs: () => deliverPushEvents.execute(),
    onTickError: (error: unknown) => {
      // eslint-disable-next-line no-console
      console.error("connectors/webhook: DeliverPushEvents tick failed", error);
    },
  });
  deliverPushEventsScheduler.start();

  // plan-webhook-completion.md Phase 4 — DeliverManifestReconciliations, the
  // manifest-reconciliation drain loop. Reuses the SAME documentIngest
  // instance every other consumer in this process uses (never a second
  // DocumentIngestService) and the SAME manifestReconciliationStore
  // constructed above.
  //
  // isReconciliationEligible — connectors/runtime cannot read
  // webhook_container directly (rule 11; no connectors-runtime ->
  // connectors-webhook edge exists), so this is a plain composition-root
  // closure (the same callback-bridge pattern resolveWebhookContextDefaults
  // above already establishes for reaching connectors/webhook-owned data).
  // Takes tenantId directly (DeliverManifestReconciliations already has it
  // in scope from listPendingContainerRefs's own grouping — see that
  // callback's doc comment) rather than re-deriving it via a second,
  // unscoped listPendingContainerRefs() lookup keyed on containerRef alone
  // — containerRef is only unique per-tenant (webhook_container's primary
  // key is (tenant_id, id), not id), so that re-derivation was both
  // redundant with the caller's own already-scoped view and theoretically
  // susceptible to a cross-tenant containerRef collision. Checks BOTH
  // container state (active, fullSyncEnabled still true) AND token validity
  // (identity/'s WebhookTokenLister.list({tenantId}), filtered in-memory to
  // this container — that lister has no container filter, per the plan's
  // own documented limitation). Built via a top-level factory (below
  // main()) rather than an inline closure so its own branching doesn't
  // count against main()'s cognitive complexity (SonarQube S3776).
  const isReconciliationEligible = makeIsReconciliationEligible(webhookContainerStore, webhookTokenLister);

  // onReconciliationCompleted — the health-surface write-back bridge
  // (mirrors onDeliverySucceeded/onDeliveryError above: writes through
  // webhookContainerStore's own dedicated method, catches and logs rather
  // than ever rejecting, since DeliverManifestReconciliations AWAITS this
  // after the row is already durably resolved — a bookkeeping failure here
  // must never be treated as the reconciliation itself having failed).
  const onReconciliationCompleted = (
    tenantId: string,
    containerRef: string,
    result: { deletedCount: number; error: string | null },
  ): Promise<void> => {
    return webhookContainerStore
      .recordReconciliationCompleted(tenantId, containerRef, { at: SYSTEM_CLOCK.now().toISOString(), deletedCount: result.deletedCount, error: result.error })
      .catch((cause: unknown) => {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: recordReconciliationCompleted failed (reconciliation already resolved)", cause);
      });
  };

  const deliverManifestReconciliations = new DeliverManifestReconciliations({
    manifestReconciliationStore,
    documentIngest,
    isReconciliationEligible,
    onReconciliationCompleted,
    clock: SYSTEM_CLOCK,
    randomSource: SYSTEM_RANDOM_SOURCE,
    onOutcome: (outcome) => {
      connectorsWebhookManifestReconciliationTotal.add(1, { outcome });
    },
    onReconciliationLagTick: (ageSeconds, tenantId, containerRef) => {
      connectorsWebhookManifestReconciliationLagHistogram.record(ageSeconds, { tenant_id: tenantId, container_ref: containerRef });
    },
    onDeleteIssued: () => {
      connectorsWebhookManifestDeletesCounter.add(1);
    },
  });

  // Gated on CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED — independent
  // of connectorsWebhookConfig.enabled (the receiver's own kill switch) and
  // of any per-container fullSyncEnabled flag (plan's Assumptions: "this
  // global switch is for a suspected bug in the reconciliation code itself").
  // Same scheduler cadence as deliverPushEventsScheduler above (rule 13 —
  // this cadence is owned by connectors/runtime, not connectors/webhook).
  if (connectorsWebhookConfig.manifestReconciliation.enabled) {
    const deliverManifestReconciliationsScheduler = new IntervalScheduler({
      intervalMs: connectorsConfig.runtime.schedulerTickIntervalMs,
      runDueSyncs: () => deliverManifestReconciliations.execute(),
      onTickError: (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: DeliverManifestReconciliations tick failed", error);
      },
    });
    deliverManifestReconciliationsScheduler.start();
  }

  // The receiver's own dedicated node:http listener (spec-modules.md "HTTP
  // surface topology": one dedicated listener per transport-owning surface,
  // never a sub-path mount). Gated on connectorsWebhookConfig.enabled — the
  // SAME log-and-skip try/catch shape as d.13's accounts transport below,
  // since a broken new surface must not take down the already-bound
  // mcp/wiki/skills listeners above. When disabled, NOTHING is
  // registered — spec "Rollout & operability": "an incoming POST gets a
  // plain 404 from the surrounding server, not a 401/503 from the module (no
  // existence oracle)" — simply skipping construction/listen achieves this
  // correctly.
  if (connectorsWebhookConfig.enabled) {
    try {
      const { server: connectorsWebhookHttpServer } = createWebhookReceiverServer(webhookReceiverDeps, {
        readinessCheck: async () => {
          try {
            await pools.default.query("SELECT 1");
            return true;
          } catch {
            return false;
          }
        },
        maxBodyBytes: connectorsWebhookConfig.bodySizeCapBytes,
      });

      const connectorsWebhookHttpPort = connectorsWebhookConfig.port ?? DEFAULT_CONNECTORS_WEBHOOK_HTTP_PORT;
      // Same reasoning as accountsHttpServer's/adminHttpServer's own 'error'
      // listeners below — a bind failure (e.g. EADDRINUSE) surfaces
      // asynchronously via the server's OWN 'error' event, AFTER this
      // try/catch has already returned, so it needs its own handler or it
      // crashes the WHOLE process (mcp/wiki/skills/accounts/admin
      // included).
      connectorsWebhookHttpServer.on("error", (error) => {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: transport failed after starting — surface disabled", error);
      });
      connectorsWebhookHttpServer.listen(connectorsWebhookHttpPort);
    } catch (cause) {
      // eslint-disable-next-line no-console
      console.error("connectors/webhook: failed to start transport — surface disabled", cause);
    }
  }

  // plan-agent-notes.md Phase 3 — the notes listener (own node:http server, TLS at the reverse proxy). Gated on
  // AGENT_NOTES_ENABLED (default OFF): flag off constructs and starts nothing. The agent_note_key resolver is built
  // only here and handed only to this listener: /mcp resolves api_key/oauth through its own dispatcher, so an agent
  // key presented there is just an unknown api_key token (401), and an api_key presented here is the wrong kind (401).
  // One use-case set shared by the listener and the MCP memory adapter (R19 parity, one count cache).
  // plan-agent-memory.md Phase 4: per-tenant costing settings, always constructed.
  const memoryCosting = composeMemoryCosting({ config: agentNotesConfig, pools, tenantResolver, usageQuery, usageSummary: getUsageSummary, meter: metrics.getMeter("@knowhow/agent-notes") });
  const agentNotesUseCases = composeAgentNotesUseCases({
    tenantSettings: memoryCosting.tenantNoteSettings,
    config: agentNotesConfig,
    ingest: ingestSourcedPushEvent,
    inboxStatus: agentNotesInboxStatus,
    documentCatalog: agentNotesDocumentCatalog,
    groupMembership: memberGroups,
    metrics: agentNotesTelemetry.metrics,
  });
  const agentNotesLimiters = composeAgentNotesLimiters(agentNotesConfig);
  // Expiry sweep (spec-shared-memory.md Phase 3): constructed and started only with the listener flag AND AGENT_NOTES_EXPIRY_ENABLED.
  const agentNotesExpiryScheduler = composeAgentNotesExpiryScheduler({
    config: agentNotesConfig,
    ingest: ingestSourcedPushEvent,
    inboxStatus: agentNotesInboxStatus,
    documentCatalog: agentNotesDocumentCatalog,
    groupMembership: memberGroups,
    metrics: agentNotesTelemetry.metrics,
    listActiveTenantIds: async () => (await agentNotesTenantLister.listCreatedBefore(new Date())).map((t) => t.id),
  });
  agentNotesExpiryScheduler?.start();
  // Orphaned-group-note hygiene (plan-memory-groups.md G3): constructed and started only with the listener flag.
  const groupReconcileScheduler = composeGroupReconcileScheduler({
    config: agentNotesConfig,
    ingest: ingestSourcedPushEvent,
    inboxStatus: agentNotesInboxStatus,
    documentCatalog: agentNotesDocumentCatalog,
    groupMembership: memberGroups,
    groupDirectory: memberGroups,
    metrics: createGroupReconcileInstruments(metrics.getMeter("@knowhow/agent-notes")),
    listActiveTenantIds: async () => (await agentNotesTenantLister.listCreatedBefore(new Date())).map((t) => t.id),
  });
  groupReconcileScheduler?.start();
  registerAgentNotesSchedulerInfo(metrics.getMeter("@knowhow/agent-notes"), schedulerInfoState(agentNotesConfig));
  registerGroupReconcileSchedulerInfo(metrics.getMeter("@knowhow/agent-notes"), agentNotesConfig);
  // Observations (beliefs) job, plan-agent-memory.md Phase 5: constructed and started only with all three flags (notes, admin settings, job).
  const observationsMeter = metrics.getMeter("@knowhow/agent-notes");
  const noteCorpusReader = new PgNoteCorpusReader(pools, tenantResolver);
  const observationsScheduler = composeObservationsScheduler({
    config: agentNotesConfig,
    costing: memoryCosting,
    corpusReader: noteCorpusReader,
    beliefLookup: noteCorpusReader,
    ingest: documentIngest,
    models: { general: chatModel, indexing: indexingChatModel },
    instruments: createObservationInstruments(observationsMeter),
    groupDirectory: memberGroups,
    listActiveTenantIds: async () => (await agentNotesTenantLister.listCreatedBefore(new Date())).map((t) => t.id),
    logger: consoleNotesLogger,
  });
  observationsScheduler?.start();
  registerObservationsSchedulerInfo(observationsMeter, observationsSchedulerState(agentNotesConfig));
  // eslint-disable-next-line no-console
  console.info("agent_notes.observations_config", { scheduler: observationsSchedulerState(agentNotesConfig), intervalMs: agentNotesConfig.observationsJobIntervalMs });
  if (agentNotesConfig.enabled) {
    startAgentNotesListener({
      limiters: agentNotesLimiters,
      config: agentNotesConfig,
      ingest: ingestSourcedPushEvent,
      inboxStatus: agentNotesInboxStatus,
      documentCatalog: agentNotesDocumentCatalog,
      groupMembership: memberGroups,
      agentKeyResolver,
      metrics: agentNotesTelemetry.metrics,
      useCases: agentNotesUseCases,
      onMemberIdMissing: () => memoryInstruments.viewerMissing.add(1, { surface: "list", reason: "member_credential_without_member_id" }),
    });
  }

  // d.9 — indexing/'s SECOND public port, `IndexQuery` (freeze #4,
  // docs/plans/plan-phase-4.md "A. IndexQuery"), backed by
  // indexing/adapters/postgres. Reuses the SAME (pool map, TenantResolver)
  // pair as PgDocumentStore/PgVectorStore above (d.7) rather than a second
  // resolve-then-acquire copy — this adapter is a distinct door from the
  // connector-facing DocumentIngest port, not a distinct connection
  // convention (architecture rule 14).
  //
  // `graphStore` (Layer 4's AGE adapter) was already constructed above,
  // ahead of `documentIngest`, since `DocumentIngestService` needs it too —
  // reused here, not re-constructed, for `PgIndexQuery`'s `neighbors`
  // depth > 1 arm (the only thing that calls it on the read side).
  // Decision D1 / Assumption A9 (docs/plans/plan-context-intelligence.md):
  // `indexingConfig.recurringWindowsEnabled` is INDEXING_RECURRING_WINDOWS's
  // resolved value, threaded here at the composition root (architecture
  // rule 13) — `PgIndexQuery` itself never reads `process.env`.
  //
  // plan-workstream-3 Phase 5: `hybridRetrieval` is
  // INDEXING_HYBRID_RETRIEVAL's resolved value (default OFF), and
  // `onLexicalArmOutcome` is the optional-callback convention W2 established
  // (`indexing/` imports no OTel; the counter is built here, at the
  // composition root, on indexing's OWN meter — rule 13). Outcome label only:
  // no query text, no tenant id (cardinality + PII).
  const indexingMeter = metrics.getMeter("@knowhow/indexing");
  const hybridLexicalArmCounter = indexingMeter.createCounter("indexing_hybrid_lexical_arm_total", {
    description:
      "Hybrid-retrieval lexical arm outcomes, labeled by outcome (contributed|empty|error): contributed = the FTS arm returned >= 1 row, empty = it ran and matched nothing (stopword-only query included), error = it threw and search degraded to the dense list. Not recorded when INDEXING_HYBRID_RETRIEVAL is off or the query text was skipped by the lexical guard — docs/plans/plan-workstream-3.md Phase 5",
  });
  // plan-workstream-5 Phase 3: `efSearch` is INDEXING_HNSW_EF_SEARCH
  // after a once-at-boot probe (`SELECT '[1]'::vector, current_setting('hnsw.ef_search')`, which also loads pgvector; unset on probe failure).
  // `onDenseArmOutcome` feeds two instruments labeled only by `shape` (ann|default|strict; no tenant id,
  // no query text — cardinality + PII): statement duration + short-return count.
  // `shape` (ann|default, bounded) separates the ANN-ordered statement from
  // today's so their latency/short-fill can be compared.
  const denseDurationHistogram = indexingMeter.createHistogram("indexing_dense_arm_duration_ms", {
    description:
      "Wall-clock of the dense candidate statement per query, ms, labeled by shape (ann|default|strict; strict = scope_mode strict, always the exact scan) — docs/plans/plan-workstream-5.md Phase 3",
    unit: "ms",
  });
  const denseShortFillCounter = indexingMeter.createCounter("indexing_dense_arm_short_total", {
    description:
      "Dense candidate queries that returned fewer rows than the requested limit, labeled by shape (ann|default|strict) (ANN short-fill proxy; also fires for a tenant genuinely holding fewer eligible rows) — docs/plans/plan-workstream-5.md Phase 3",
  });
  const denseGucFallbackCounter = indexingMeter.createCounter("indexing_dense_arm_guc_fallback_total", {
    description:
      "Per-query HNSW set_config rejected and the dense query degraded, labeled by guc (ef_search|iterative_scan); non-zero means a db_target pool lacks the pgvector GUC the boot probe saw on the default pool — docs/plans/plan-workstream-5.md Phase 3",
  });
  const efSearch = await probeEfSearch(pools.default, indexingConfig.hnswEfSearch);
  const iterativeScan = await probeIterativeScan(pools.default, indexingConfig.hnswIterativeScan);
  // Effective values after probing: a knob dropped by a (possibly transient)
  // probe failure is otherwise only visible as one earlier error line.
  console.info("indexing: hnsw dense-arm settings", {
    efSearch: efSearch ?? "unset",
    iterativeScan: iterativeScan ?? "unset",
  });
  const indexQuery: IndexQuery = new PgIndexQuery(pools, tenantResolver, graphStore, indexingConfig.recurringWindowsEnabled, {
    hybridRetrieval: indexingConfig.hybridRetrievalEnabled,
    onLexicalArmOutcome: (outcome) => hybridLexicalArmCounter.add(1, { outcome }),
    efSearch,
    iterativeScan,
    onGucFallback: (guc) => denseGucFallbackCounter.add(1, { guc }),
    onDenseArmOutcome: makeDenseArmRecorder(denseDurationHistogram, denseShortFillCounter),
  });

  // d.9b — Layer 4's community-detection batch job (docs/plans/plan-phase-5.md
  // "The community-detection batch job (indexing-owned)"; spec-modules.md
  // "Background work"): indexing/'s OWN loop, wired here (not folded into
  // d.7b's RAPTOR block) because it depends on `graphStore`, which does not
  // exist until d.9 just above. Reuses the SAME `graphStore` instance d.9
  // already constructed for `PgIndexQuery.neighbors`' depth > 1 arm — never a
  // second `AgeGraphStore`. `embedder` genuinely IS still the SAME instance
  // from d.6. `enricher` is now the indexing-scoped `indexingEnricher`
  // instance constructed just above d.6
  // (docs/plans/plan-feihoa-indexing-provider.md Phase 5; ADR 0008), NOT the
  // general `enricher` from d.5 — `summarizeCommunity` is simply a new
  // consumer of that already-wired indexing-scoped `Enricher` ->
  // `InstrumentedChatModel` path, same as
  // `summarizeCluster`/`enrichChunk`/`extractPropositions`.
  const communityStore = new PgCommunityStore(pools, tenantResolver);
  const detectCommunities = new DetectCommunities({
    graphStore,
    communityStore,
    enricher: indexingEnricher,
    embedder,
  });

  // Only started when at least one tenant is configured for community
  // detection (`INDEXING_COMMUNITY_DETECTION_TENANT_IDS`) — mirrors d.7b's
  // "only start the RAPTOR scheduler if something is actually configured"
  // convention; with nothing configured (every dev/test environment's
  // default), no real timer is left running.
  if (indexingConfig.communityDetection.enabled) {
    const communityDetectionScheduler = new CommunityDetectionScheduler({
      intervalMs: indexingConfig.communityDetection.intervalMs,
      tenantIds: indexingConfig.communityDetection.tenantIds,
      detectCommunities,
    });
    communityDetectionScheduler.start();
  }

  // d.9b2 — Phase 4's cross-file-resolution batch job (docs/plans/plan-code-
  // ast-analysis.md Phase 4, "Own scheduling loop at the composition root").
  // Same background-job wiring shape as RAPTOR (d.7b)/community-detection
  // (d.9b) above: indexing/'s own store adapter on the SAME (pool map,
  // TenantResolver) pair every other indexing/ Postgres adapter in this file
  // already uses, and `graphStore`/`documentStore` are the SAME instances
  // already constructed at d.9/d.7 — never a second `AgeGraphStore` or a
  // second `PgDocumentStore`. `typeScriptCrossFileResolver.preload()` mirrors
  // `codeParser`'s own up-front grammar preload just above (d.7's own
  // `Promise.all` block) — required once before this resolver's first real
  // `resolve()` call (its own doc comment).
  const codeResolutionCursorStore = new PgCodeResolutionCursorStore(pools, tenantResolver);
  // Constructed here (hoisted above the resolvers below), rather than inline at
  // `resolveCrossFileEdges` further down, because `PythonCrossFileResolver` (docs/plans/plan-
  // workstream-d.md Phase 3, "setup.py RCE surface") ALSO needs this SAME instance as its own
  // `manifestExtractionRunner` — one `CodeAnalysisWorkerRunner`, wired to both its `parseFiles`
  // consumer (`resolveCrossFileEdges` below) and its `extractManifestName` consumer
  // (`pythonCrossFileResolver`), never two independently constructed instances. The two new
  // logging callbacks mirror `onWorkerCrash`'s own severity/shape below (a crash during manifest
  // extraction is exactly as real a signal as a crash during parsing; a watchdog timeout is this
  // phase's own third required `setup.py` guard, "manifest-extraction-watchdog-timeout").
  const codeAnalysisWorkerRunner = new CodeAnalysisWorkerThreadRunner({
    onManifestExtractionWatchdogTimeout: (context) => {
      // eslint-disable-next-line no-console
      console.error("manifest-extraction-watchdog-timeout", context);
    },
    onManifestExtractionWorkerCrash: (context, error) => {
      // eslint-disable-next-line no-console
      console.error("code-analysis-worker-crashed", { manifestKind: context.manifestKind, error });
    },
  });
  // Share the already-preloaded ingest-time `codeParser` (d.7 above) instead of letting each
  // resolver default to its own private `TreeSitterCodeParser` — that would reload every Tier 1
  // grammar four more times at startup for zero behavioral benefit (each resolver's `codeParser`
  // option exists precisely for this; the default is only meant for tests).
  const typeScriptCrossFileResolver = new TypeScriptCrossFileResolver({ codeParser });
  const phpCrossFileResolver = new PhpCrossFileResolver({ codeParser });
  const goCrossFileResolver = new GoCrossFileResolver({ codeParser });
  // `manifestExtractionRunner` (plan-workstream-d Phase 3): the SAME
  // `codeAnalysisWorkerRunner` instance constructed just above — dispatches this resolver's own
  // `setup.py` extraction off the main thread, behind that instance's watchdog.
  const pythonCrossFileResolver = new PythonCrossFileResolver({ codeParser, manifestExtractionRunner: codeAnalysisWorkerRunner });
  // docs/plans/plan-extend-graph.md Phase 9 (Workstream C, JVM cluster) — same shared-`codeParser`
  // wiring convention as the four Tier 1 resolvers above. `onManifestEvent` logs the two
  // manifest-security events (`manifest-xxe-rejected` at `error` severity — a probable
  // exploitation attempt; `manifest-size-exceeded` at `warn` — a guard doing its job) per that
  // phase's own alerting-parity decision.
  const javaCrossFileResolver = new JavaCrossFileResolver({
    codeParser,
    onManifestEvent: (event) => {
      if (event.type === "xxe-rejected") {
        // eslint-disable-next-line no-console
        console.error("manifest-xxe-rejected", event);
      } else {
        // eslint-disable-next-line no-console
        console.warn("manifest-size-exceeded", event);
      }
    },
  });
  const kotlinCrossFileResolver = new KotlinCrossFileResolver({
    codeParser,
    onManifestEvent: (event) => {
      if (event.type === "xxe-rejected") {
        // eslint-disable-next-line no-console
        console.error("manifest-xxe-rejected", event);
      } else {
        // eslint-disable-next-line no-console
        console.warn("manifest-size-exceeded", event);
      }
    },
  });
  await Promise.all([
    typeScriptCrossFileResolver.preload(),
    phpCrossFileResolver.preload(),
    goCrossFileResolver.preload(),
    pythonCrossFileResolver.preload(),
    javaCrossFileResolver.preload(),
    kotlinCrossFileResolver.preload(),
  ]);
  // AMENDED (Decision 16, plan-workstream-d Phase 1/2, 2026-09-26): named once so
  // BOTH `resolveCrossFileEdges` below AND the new `tenantCandidateIndexBuilder` further down get
  // the identical resolver list — the tenant-wide index build dispatches to each resolver's own
  // optional `extractCandidateName?()` the same way `resolve-cross-file-edges.ts` itself dispatches
  // by `supports()`, and both need the SAME set of registered resolvers, never two independently
  // maintained lists.
  const crossFileResolvers = [
    typeScriptCrossFileResolver,
    phpCrossFileResolver,
    goCrossFileResolver,
    pythonCrossFileResolver,
    javaCrossFileResolver,
    kotlinCrossFileResolver,
  ];
  const resolveCrossFileEdges = new ResolveCrossFileEdges({
    documentStore,
    cursorStore: codeResolutionCursorStore,
    // Phase 5 (docs/plans/plan-code-ast-analysis.md) adds PHP/Go/Python
    // resolver instances to the SAME list Phase 4 introduced for TS/JS; Phase 9
    // (docs/plans/plan-extend-graph.md) adds Java/Kotlin the same way — no
    // orchestration change here; `resolve-cross-file-edges.ts` dispatches by
    // each resolver's own `supports()`.
    crossFileResolvers,
    graphStore,
    // The SAME instance `pythonCrossFileResolver` above was wired with (as its own
    // `manifestExtractionRunner`) — never a second `CodeAnalysisWorkerThreadRunner`.
    workerRunner: codeAnalysisWorkerRunner,
    onLanguageResolveFailure: (context, error) => {
      // eslint-disable-next-line no-console
      console.warn("indexing: cross-file resolver failed for one language — will retry next run", { ...context, error });
    },
    onFileWriteFailure: (context, error) => {
      // eslint-disable-next-line no-console
      console.warn("indexing: cross-file edge write failed for one file — will retry next run", { file: context, error });
    },
    onWorkerCrash: (context, error) => {
      // eslint-disable-next-line no-console
      console.error("code-analysis-worker-crashed", { file: context, error });
    },
  });

  // AMENDED (Decision 16, plan-workstream-d Phase 1/2, 2026-09-26): the tenant-wide
  // cross-container candidate-index builder — same `documentStore` instance (d.9 above, never a
  // second `PgDocumentStore`), same `crossFileResolvers` list just constructed above. Injected
  // into `ResolutionScheduler` below, never called directly by `resolveCrossFileEdges` (which only
  // ever THREADS a candidate list through, per its own comment — building it is this class's job).
  const tenantCandidateIndexBuilder = new TenantCandidateIndexBuilder({
    documentStore,
    crossFileResolvers,
    onManifestSizeCapExceeded: (context) => {
      // eslint-disable-next-line no-console
      console.warn("manifest-size-exceeded", context);
    },
    onCrossContainerNameCollision: (event) => {
      // eslint-disable-next-line no-console
      console.warn("cross-container-name-collision", event);
    },
  });

  // Only started when at least one tenant is configured for RAPTOR —
  // REUSES `indexingConfig.raptor`'s own tenant-id list/enabled flag
  // (docs/plans/plan-code-ast-analysis.md Phase 4: "the tick iterates the
  // same tenant-id list RAPTOR's own scheduler already enumerates"), not a
  // separate `INDEXING_RESOLUTION_TENANT_IDS` var — mirrors d.7b's/d.9b's
  // "only start the scheduler if something is actually configured"
  // convention; with nothing configured (every dev/test environment's
  // default), no real timer is left running.
  if (indexingConfig.raptor.enabled) {
    const resolutionScheduler = new ResolutionScheduler({
      intervalMs: indexingConfig.resolution.intervalMs,
      tenantIds: indexingConfig.raptor.tenantIds,
      containerTimeoutMs: indexingConfig.resolution.containerTimeoutMs,
      resolveCrossFileEdges,
      // PgDocumentStore already satisfies ContainerDiscovery structurally
      // (its own `listCodeContainers` method) — no adapter wrapper needed.
      containerDiscovery: documentStore,
      // AMENDED (Decision 16, plan-workstream-d Phase 1/2, 2026-09-26).
      tenantCandidateIndexBuilder,
      tenantIndexBuildTimeoutMs: indexingConfig.resolution.tenantIndexBuildTimeoutMs,
      onTenantDiscoveryError: (tenantID, error) => {
        // eslint-disable-next-line no-console
        console.error("indexing: resolution container discovery failed for tenant", { tenantId: tenantID, error });
      },
      onTenantIndexBuildError: (tenantID, error) => {
        // eslint-disable-next-line no-console
        console.error("indexing: tenant-wide candidate-index build failed for tenant — degraded to intra-container-only resolution this tick", {
          tenantId: tenantID,
          error,
        });
      },
      onTenantIndexBuildTimeout: (tenantID) => {
        // Distinct event name from onTenantIndexBuildError above, mirroring
        // onContainerTimeout's own distinctness from onContainerError below
        // (plan-workstream-d Phase 2).
        // eslint-disable-next-line no-console
        console.error("resolution-tenant-index-build-timeout", { tenantId: tenantID });
      },
      onContainerError: (tenantID, repo, branch, error) => {
        // eslint-disable-next-line no-console
        console.error("indexing: resolution run failed for a container — will retry next tick", { tenantId: tenantID, repo, branch, error });
      },
      onContainerTimeout: (tenantID, repo, branch) => {
        // Distinct event name from onContainerError above (docs/plans/
        // plan-code-ast-analysis.md Phase 4: "a distinct logged event
        // (resolution-job-timeout) separate from a normal low-import-count
        // completion").
        // eslint-disable-next-line no-console
        console.error("resolution-job-timeout", { tenantId: tenantID, repo, branch });
      },
    });
    resolutionScheduler.start();
  } else {
    // Cross-file import/call resolution never runs for any tenant while RAPTOR is off, even
    // though code-analysis chunking (d.7 above) still runs unconditionally — flag this at
    // startup rather than leaving it silently inferable only from an empty resolution graph.
    // eslint-disable-next-line no-console
    console.warn(
      "indexing: cross-file edge resolution disabled — ResolutionScheduler reuses RAPTOR's tenant list " +
        "(indexingConfig.raptor.enabled/tenantIds) and RAPTOR is not enabled, so code documents will chunk " +
        "and index but their import/call edges will never resolve for any tenant",
    );
  }

  // d.9c — reconciliation/'s own background sweep (spec-reconciliation.md,
  // decided/implemented). Same background-job wiring shape as RAPTOR
  // (d.7b)/community-detection (d.9b) just above: indexing/'s THIRD and
  // FOURTH public ports (`ReconciliationSource`/`ConflictAdmin`), each on
  // the SAME (pool map, TenantResolver) pair every other indexing/ Postgres
  // adapter in this file already uses — never a second pool map or a second
  // `PgTenantResolver` instance. `PgConflictAdmin` is constructed here (not
  // inside d.13's accounts try/catch below) because it has no dependency on
  // accounts/'s own adapters — d.13 only injects the three thin
  // ListConflicts/DismissConflict/RevertResolution wrappers that consume it.
  const reconciliationSource = new PgReconciliationSource(pools, tenantResolver);
  const conflictAdmin = new PgConflictAdmin(pools, tenantResolver);

  // `enrichmentLayerConfigAdmin` (indexing/'s SIXTH public port) is now
  // constructed earlier, alongside `graphStore`/`documentIngest` above — see
  // that construction site's own comment (docs/plans/plan-improve-code-
  // indexing.md Phase 5) for why: `DocumentIngestService` needs its
  // `EnrichmentLayerConfigResolver` half injected at construction time, which
  // happens well before this point in the file. d.13's accounts wrapper
  // further down still consumes the same instance via this variable name.

  // reconciliation/'s dependency on enrichment/'s ConflictJudge arm reuses
  // the SAME `enricher` (`LlmEnricher`) instance already constructed at d.5
  // — it implements Enricher/QueryRewriter/PageSynthesizer/ConflictJudge on
  // one class (spec-reconciliation.md "Composition root wiring": "the SAME
  // single enrichment/ implementation instance every other arm is wired to,
  // never a separate instantiation"), same convention as wiki/'s
  // `pageSynthesizer = enricher` above.
  const reconciliationSweep = new ReconciliationSweep({
    reconciliationSource,
    conflictJudge: enricher,
    tenantResolver,
    maxJudgmentsPerRun: reconciliationConfig.maxJudgmentsPerRun,
    preFilterThreshold: reconciliationConfig.preFilterThreshold,
    findCandidatesLimit: reconciliationConfig.findCandidatesLimit,
    listFactIdsPageSize: reconciliationConfig.listFactIdsPageSize,
  });

  // Only started when the kill switch is on AND at least one tenant is
  // configured (`RECONCILIATION_TENANT_IDS`) — mirrors d.7b's/d.9b's "only
  // start the scheduler if something is actually configured" convention;
  // with nothing configured (every dev/test environment's default), no
  // real timer is left running.
  if (reconciliationConfig.enabled && reconciliationConfig.tenantIds.length > 0) {
    const reconciliationScheduler = new ReconciliationScheduler({
      intervalMs: reconciliationConfig.intervalMs,
      tenantIds: reconciliationConfig.tenantIds,
      runSweep: reconciliationSweep,
      onTenantError: (tenantID: string, error: unknown) => {
        // eslint-disable-next-line no-console
        console.error("reconciliation: sweep failed for tenant", { tenantId: tenantID, error });
      },
    });
    reconciliationScheduler.start();
  }

  // conventions/ (docs/plans/plan-codebase-conventions.md Phase 2): the protective reconcile loop (sensitivity re-check, orphan
  // removal) ALWAYS starts, whatever CONVENTIONS_ENABLED / CONVENTIONS_TENANT_IDS say, so the rollback switches can never stop
  // protection. Generation is deterministic (no LLM): the operator CLI (conventions-run-cli.ts) and, Phase 4, a generation scheduler that visits allowlisted tenants only and generates only while CONVENTIONS_ENABLED is on.
  const conventionsConfig = loadConventionsConfig();
  const conventionsRuntime = composeConventions({
    config: conventionsConfig,
    pools,
    tenantResolver,
    ingest: documentIngest,
    // Scheduled deterministic generation (Phase 4): the SAME parser worker and resolver list indexing uses, so no second ONNX/worker pool.
    evidenceDeps: { parser: new ParseCodeFilesOffLoop({ workerRunner: codeAnalysisWorkerRunner }), resolvers: crossFileResolvers },
    tenants: new PgTenantLister(pools.default),
    telemetry: createConventionsTelemetry(metrics.getMeter("@knowhow/conventions")),
  });
  conventionsRuntime.start();

  // search/'s SEARCH_* config (ranking weights, HyDE timeout, overfetch
  // factor/floor/cap, default limit) — this phase's new config namespace
  // (search.config.ts did not exist before Phase 4). `buildRankingWeights`
  // merges any set overrides onto @knowhow/search's own shipped
  // `DEFAULT_RANKING_WEIGHTS`, one level deep; RankingPolicy's normative
  // orderings are unaffected by any value here.
  const rankingWeights = buildRankingWeights(searchConfig);

  // search/'s three `Query` port use cases (freeze #4:
  // `Search`/`GetRef`/`GetRelated` — spec-mcp-server.md /
  // docs/plans/plan-phase-4.md "B/C. The Search pipeline / RankingPolicy").
  // `queryRewriter: enricher` reuses the SAME `LlmEnricher` instance
  // constructed at d.5 above — it implements BOTH freeze-#1 per-consumer
  // ports (`Enricher` for indexing/, `QueryRewriter` for search/), so no new
  // construction is needed, only this new consumer of its query arm.
  // `search/` receives no connection and no `tenancy/` dependency of its own
  // (spec-search.md decision 10) — every dependency here is another module's
  // already-constructed public port.
  const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
  const rankingPolicy = new RankingPolicy(rankingWeights);

  // docs/plans/plan-cross-encoder-reranking.md Phase 3 — stage 4.5's
  // per-request outcome counter, the SAME optional-callback convention
  // already established for `SynthesizeAnswer.onOutcome` ->
  // `search_answer_synthesis_total` below, reusing the SAME `searchMeter`
  // instance (constructed once, just below) rather than a second meter.
  const searchMeter = metrics.getMeter("@knowhow/search");
  const searchRerankTotalCounter = searchMeter.createCounter("search_rerank_total", {
    description:
      "Search stage 4.5 (Rerank) outcomes, labeled by outcome (applied|fallback|disabled|skipped) — fallback covers a timeout, thrown error, rawScores length mismatch, or the RERANKING_MAX_CONCURRENT cap; disabled means SEARCH_RERANK_ENABLED is off and no port call was made; skipped means a cursor-continuation page deliberately declined the port call to preserve its cursor's mint-time score scale (not a degradation)",
  });

  // plan-workstream-2 Phase 5 — the query-level retrieval
  // instruments the plan names (spec-search.md "Success metrics"'s
  // coverage-signal + latency prose), built on the SAME `searchMeter` and the
  // SAME optional-callback convention as `search_rerank_total` just above,
  // wired via `SearchDeps.onQueryOutcome` into the `Search` construction
  // below. Query text NEVER enters either instrument's attributes — OTel
  // attributes are operator-visible and not tenant-isolated
  // (spec-llm-observability.md); query text surfaces only in the
  // coverage-signal structured log inside the callback below, which the spec
  // explicitly sanctions.
  const recordQueryOutcomeMetrics = createQueryOutcomeRecorder(searchMeter);
  const searchQueryOutcomeCounter = searchMeter.createCounter("search_query_outcome_total", {
    description:
      "First-page search outcomes, labeled by outcome (ok|zero_results|low_score) and effective route (lookup|standard|complex|off; compare zero_results/low_score per route to catch routing hurting recall): zero_results counts a first page returning nothing (a cursor continuation returning nothing is pagination ending, not a coverage gap, and is never counted here); low_score counts a non-empty first page whose top final score is below SEARCH_LOW_SCORE_FLOOR, only when that floor is configured; everything else is ok — docs/plans/plan-workstream-2.md Phase 5",
  });

  // plan-workstream-4 A3 — SEARCH_INCLUDE_SUMMARIES
  // (=== "true", restart to apply, default off).
  const searchSourceTypes = readSearchSourceTypesFromEnv(process.env);
  const sourceTypeStartup = describeSearchSourceTypes(searchSourceTypes, indexingConfig.raptor.enabled);
  // eslint-disable-next-line no-console
  console.info(sourceTypeStartup.info);
  if (sourceTypeStartup.warn !== undefined) {
    // eslint-disable-next-line no-console
    console.warn(sourceTypeStartup.warn);
  }

  const searchResultSourceTypeCounter = searchMeter.createCounter("search_result_source_type_total", {
    description:
      "Results returned on first pages, by candidate source type (chunk|proposition|summary|community), incremented by count — docs/plans/plan-workstream-4.md 3a. Zero is ambiguous (switch off vs emptied summary set): read with the startup and raptor-job log lines",
  });

  // Seed each series at 0 so "enabled but returning nothing" is a flat line,
  // not an absent series (and rate()/increase() see the first real increment).
  // Tenant-less on purpose: per-tenant series appear on first real result.
  for (const sourceType of searchSourceTypes) {
    searchResultSourceTypeCounter.add(0, { source_type: sourceType });
  }

  // docs/plans/plan-agent-notes.md Phase 4 (R28): results returned by document source. `source` is bucketed into the closed
  // RESULT_SOURCE_LABELS set (+ other) by `recordResultsReturned`, never taken from the raw document source.
  const searchResultsReturnedCounter = searchMeter.createCounter("search_results_returned_total", {
    description:
      "Results returned (every page), by document source (closed set: confluence|github|slack|code|webhook|notion|agent-notes|conventions|other; other also covers summaries and communities). Shows whether agent notes are ever retrieved (spec-agent-notes.md R28)",
  });
  seedResultSourceLabels(searchResultsReturnedCounter);
  // R20d: hits whose document source is in SEARCH_UNVERIFIED_SOURCES (default agent-notes) are marked unverified. Always wired
  // (notes may exist after the feature was toggled off); the lookup fails the search rather than returning an unmarked note.
  const unverifiedSources = { origins: loadUnverifiedSources(), lookup: new PgHitSourceLookup(pools, tenantResolver) };

  const searchCursorRejectedCounter = searchMeter.createCounter("search_cursor_rejected_total", {
    description:
      "Continuation pages rejected as an invalid cursor, by reason (filter_hash|rerank_scale|rerank_window|query|malformed) and has_viewer (true|false: a filter_hash rejection with has_viewer=true points at a viewer change between pages). A spike right after a deploy or switch flip (e.g. SEARCH_INCLUDE_SUMMARIES, rerank config) is in-flight cursors being invalidated, not a bug; malformed is client error/tampering",
  });

  seedCursorRejectedLabels(searchCursorRejectedCounter);

  // plan-rag-gaps-2026-12.md Phases 1, 2, 4, 5: annotation counters (closed label sets, INV-X2; counters and logs only, no alert rule).
  const searchAnnotationHooks = createSearchAnnotationHooks(searchMeter);
  const { onInjectionSuspected } = searchAnnotationHooks;
  // INV-E1/E3: `expose` without a floor runs as `observe` (error log, never a startup failure); one warning when `unknown` is certain.
  const evidenceStartup = evidenceStartupMessages(searchConfig, indexingConfig.hybridRetrievalEnabled);
  if (evidenceStartup.error !== undefined) {
    // eslint-disable-next-line no-console
    console.error(`server: ${evidenceStartup.error}`);
  }
  if (evidenceStartup.warning !== undefined) {
    // eslint-disable-next-line no-console
    console.warn(`server: ${evidenceStartup.warning}`);
  }

  // plan-workstream-6 D4/D10: fail startup on hybrid x multi-query; warn
  // when multi-query runs on the exact dense statement.
  const multiQueryWarning = checkMultiQueryCompatibility(searchConfig, indexingConfig);
  if (multiQueryWarning !== undefined) {
    // eslint-disable-next-line no-console
    console.warn(`server: ${multiQueryWarning}`);
  }
  // docs/plans/plan-codebase-conventions.md Phase 5 (R23): the profile pointer. Wired only while CONVENTIONS_ENABLED (flag off =
  // search never even calls it); the adapter additionally short-circuits for a tenant off the allowlist. Failures never fail a search.
  const conventionsPointerFailureCounter = searchMeter.createCounter("conventions_pointer_lookup_failures_total", {
    description:
      "Conventions-profile pointer lookups that failed or timed out, by reason (error|timeout). The search still returned, without a pointer; sustained means the pointer path is silently broken",
  });
  const conventionsPointers = conventionsConfig.enabled
    ? new PgContainerProfileLookup(pools, tenantResolver, { profileSource: PROFILE_SOURCE, enabled: true, tenantIds: conventionsConfig.tenantIds })
    : undefined;
  const searchUseCase = new Search({
    embedder,
    ...(conventionsPointers !== undefined
      ? {
          conventionsPointers,
          onConventionsPointerFailure: (reason: "error" | "timeout", error: unknown) => {
            conventionsPointerFailureCounter.add(1, { reason });
            // eslint-disable-next-line no-console
            console.warn("server: conventions pointer lookup degraded to no pointer", { reason, error: error instanceof Error ? error.name : "unknown" });
          },
        }
      : {}),
    onCursorRejected: (reason, { hasViewer }) => {
      searchCursorRejectedCounter.add(1, { reason, has_viewer: String(hasViewer) });
      // A viewer mismatch surfaces as filter_hash; this log is the only way to tell the cause. Never log the viewer value.
      // eslint-disable-next-line no-console
      console.debug("search.cursor_rejected", { event: "search.cursor_rejected", reason, hasViewer });
    },
    onScopeAnnotation: searchAnnotationHooks.onScopeAnnotation,
    onAnnotationDegraded: searchAnnotationHooks.onAnnotationDegraded,
    onInjectionSuspected,
    onStrictScope: searchAnnotationHooks.onStrictScope,
    onStrictScopeEmpty: searchAnnotationHooks.onStrictScopeEmpty,
    onStrictScopeEmptyResult: searchAnnotationHooks.onStrictScopeEmptyResult,
    onInjectionScanDuration: searchAnnotationHooks.onInjectionScanDuration,
    hybridRetrieval: indexingConfig.hybridRetrievalEnabled,
    onEvidence: searchAnnotationHooks.onEvidence,
    unverifiedSources,
    onResultSources: (sources) => recordResultsReturned(searchResultsReturnedCounter, sources),
    queryRewriter: enricher,
    ...(queryActivity ? { queryActivity } : {}),
    indexQuery,
    queryPlanner,
    rankingPolicy,
    sourceTypes: searchSourceTypes,
    // hyde/overfetch/limit/D3 inferQueryContext/D1 adaptiveRouting/D1-D4-D6 multi-query/rerank knobs.
    ...buildSearchTuning(searchConfig),
    // Stage 4.5 (Rerank) — default-on since Phase 4's golden-set validation
    // pass (2026-08-13): real Postgres, real ONNX cross-encoder, applied
    // cleanly on every query with zero fallbacks, no precision@10/MRR
    // regression against the Phase 1 baseline. SEARCH_RERANK_ENABLED=false
    // opts back out.
    reranker,
    onRerankOutcome: (outcome) => searchRerankTotalCounter.add(1, { outcome }),
    // plan-workstream-2 Phase 5 — the query-level instruments +
    // coverage-signal log, classified HERE at the composition root: `search/`
    // carries the raw facts only and stays policy-free about what a "low"
    // score is (the floor is `searchConfig.lowScoreFloor`, a per-deployment
    // knob defaulting to disabled). The outcome counter counts FIRST-PAGE
    // queries only — zero-result rates must count queries, not exhausted
    // pagination pages (`isFirstPage` is false for cursor continuations).
    // Zero-result logging is always on; low-score logging activates only
    // when the floor is configured (Open question 3's recorded posture);
    // ok outcomes are never logged. Query text goes to the structured log
    // only, never to metric attributes.
    onQueryOutcome: (outcome) => {
      recordQueryOutcomeMetrics(outcome);
      if (!outcome.isFirstPage) {
        return;
      }
      const zeroResult = outcome.resultCount === 0;
      const lowScore =
        searchConfig.lowScoreFloor !== undefined &&
        outcome.topScore !== null &&
        outcome.topScore < searchConfig.lowScoreFloor &&
        outcome.resultCount > 0;
      recordResultSourceTypes(searchResultSourceTypeCounter, outcome);
      recordQueryOutcomeCount(searchQueryOutcomeCounter, outcome, zeroResult ? "zero_results" : lowScore ? "low_score" : "ok");
      if (zeroResult || lowScore) {
        // eslint-disable-next-line no-console
        console.info("server: search coverage signal", {
          tenantId: outcome.tenantId,
          query: outcome.query,
          resultCount: outcome.resultCount,
          topScore: outcome.topScore,
          zeroResult,
          lowScore,
        });
      }
    },
  });
  const getRefUseCase = new GetRef({
    indexQuery,
    unverifiedSources,
    injectionAnnotationEnabled: searchConfig.injectionAnnotationEnabled,
    onInjectionSuspected,
    onInjectionScanDuration: searchAnnotationHooks.onInjectionScanDuration,
    onAnnotationDegraded: searchAnnotationHooks.onAnnotationDegraded,
  });
  // GetRelated's signature is frozen (#4) but Layer 4 doesn't exist until
  // Phase 5 — indexQuery.resolveEntity/neighbors are wired to degrade to
  // empty (seam F), so this use case currently only ever surfaces the typed
  // degraded result (spec-search.md degradation table), never an error.
  const getRelatedUseCase = new GetRelated({ indexQuery });

  // docs/plans/plan-complete-wiki.md Phase 2 — search/app's new
  // SynthesizeAnswer use case, backing the wiki's opt-in "Ask" experience.
  // `answerSynthesizer: enricher` reuses the SAME `LlmEnricher` instance
  // constructed at d.5 above — it now implements Enricher/QueryRewriter/
  // PageSynthesizer/ConflictJudge/AnswerSynthesizer on one class (Phase 2's
  // own wiring instruction), so no new construction is needed, only this
  // new consumer of its answer-synthesis arm. `search: searchUseCase` reuses
  // the SAME Search instance every other search/app consumer above is wired
  // to — search/app's own use case calling its sibling use case in-process,
  // never a second Search construction. Reuses the SAME `searchMeter`
  // instance constructed above for `search_rerank_total`, rather than a
  // second meter for the same module.
  const searchAnswerSynthesisTotalCounter = searchMeter.createCounter("search_answer_synthesis_total", {
    description:
      "search/app SynthesizeAnswer outcomes, labeled by outcome (answered|abstained|no_results|synthesis_failed|excluded_by_policy) — excluded_by_policy counts requests whose every source is LLM-restricted by container policy; synthesis_failed distinctly counts a timeout/thrown-error degradation, an LLM-provider health signal distinct from the model's own editorial abstain",
  });
  const synthesizeAnswerUseCase = new SynthesizeAnswer({
    search: searchUseCase,
    answerSynthesizer: enricher,
    onOutcome: (outcome) => searchAnswerSynthesisTotalCounter.add(1, { outcome }),
  });

  // plan-memory-reflect.md Phase 3: `knowhow_reflect`. A SECOND SynthesizeAnswer instance (the wiki's above stays viewer-less and passes no
  // reflect options) with the visibility lookup that computes `containsRestricted`; no `onOutcome` here, reflect has its own `memory_reflect_*`
  // metrics (the wiki's `search_answer_synthesis_total` is not reused). `Reflect` gates on the tenant's consent, the per-member rate and the
  // budget before any retrieval or model call; there is no env switch.
  const reflectInstruments = createReflectInstruments(metrics.getMeter("@knowhow/mcp-server"));
  const reflectUseCase = new ReflectMemory({
    policy: memoryCosting.reflectPolicy,
    synthesizeAnswer: new SynthesizeAnswer({ search: searchUseCase, answerSynthesizer: enricher, visibilityLookup: unverifiedSources.lookup }),
    onCall: reflectInstruments.onCall,
    onSources: reflectInstruments.onSources,
    onAbstain: reflectInstruments.onAbstain,
    // eslint-disable-next-line no-console
    onWarn: (event, fields) => console.warn(event, fields),
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 ("Observability &
  // rollback") — mcp-server/'s own module-scoped meter (architecture rule
  // 13: metrics wired under that module's own namespace, never commingled
  // with another module's), matching the identityMeter/searchMeter pattern
  // used elsewhere in this file. `mcp_full_context_requests_total` counts
  // real `full_context: true` requests against knowhow_search/
  // knowhow_related, regardless of `compactFactContextEnabled`'s own state
  // — the named signal for whether real traffic requests expansion often
  // enough to reconsider the compact field set. Built here and passed down
  // as an explicit callback into `mcpServerDeps` below — the SAME "counter
  // built in main.ts, passed down as an explicit arg" shape already used
  // for `searchRerankTotalCounter`/`onRerankOutcome` (above, around
  // `Search`'s own construction) and for identityMeter's
  // `oauthResolutionFailures` counter (d.2c above).
  const mcpServerMeter = metrics.getMeter("@knowhow/mcp-server");
  const mcpFullContextRequestsCounter = mcpServerMeter.createCounter("mcp_full_context_requests_total", {
    description:
      "knowhow_search/knowhow_related calls that explicitly set full_context: true, regardless of MCP_COMPACT_FACT_CONTEXT_ENABLED's own state — the escape hatch's real-traffic usage signal",
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 3 ("Observability &
  // rollback"; spec-axi.md Observability NFR) — the SAME `mcpServerMeter`
  // instance constructed just above for `mcp_full_context_requests_total`,
  // rather than a second meter for the same module (architecture rule 13).
  // `outcome: "success" | "encode_failed" | "disabled" | "input_too_large"`
  // mirrors the sibling degradation-rate counters this repo already has
  // (`search_rerank_total{outcome}`, `search_answer_synthesis_total{outcome}`)
  // — see tool-registrations.ts's own doc comment on `ResponseFormatOutcome`
  // for why this is scoped to `response_format: "toon"` calls only, never
  // plain JSON ones.
  const mcpResponseFormatRequestsCounter = mcpServerMeter.createCounter("mcp_response_format_requests_total", {
    description:
      "response_format: \"toon\" requests to knowhow_search/knowhow_fetch/knowhow_related, labeled by outcome (success|encode_failed|disabled|input_too_large) — how often/why TOON encoding fails, not just how often it's requested",
  });

  const onProjectsResourceRead = createProjectsResourceReadHook(mcpServerMeter);

  const mcpFetchDurationHistogram = mcpServerMeter.createHistogram("mcp_fetch_duration_ms", {
    unit: "ms",
    description:
      "knowhow_fetch wall time by ref_type (doc|chunk|prop|summary|unknown) and outcome (found|not_found|invalid_ref|error). Watch summary latency (aggregate member lookup is unbounded in chunk_ids) and summary/not_found (aggregate refs dangling after a RAPTOR rebuild)",
  });

    // d.10 — mcp-server/'s dependency on search/app's three Query use cases
  // (above) plus, at its request edge, identity/'s `ApiKeyResolver`
  // (constructed at d.2) — never accepted from tool arguments
  // (spec-mcp-server.md principle 4). `/ready` gates on Postgres
  // reachability through the SAME default pool every other module's adapter
  // already depends on (plan-phase-4.md risk note: "/ready" gates on
  // search/app.Search being invocable, not GetRelated).
  const mcpServerDeps = {
    search: searchUseCase,
    getRef: getRefUseCase,
    getRelated: getRelatedUseCase,
    identityResolver: mcpIdentityResolver,
    // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.1-R2.3)
    // — MCP_COMPACT_FACT_CONTEXT_ENABLED, resolved once here at the
    // composition root (architecture rule 13) and threaded flat, mirroring
    // `SearchDeps.rerankEnabled`'s shape (ports.ts's own doc comment has
    // the full rationale).
    compactFactContextEnabled: mcpServerConfig.compactFactContextEnabled,
    // docs/plans/plan-codebase-conventions.md Phase 5 (R23, R24): flag off = no pointer and no instruction.
    conventionsEnabled: conventionsConfig.enabled,
    onFullContextRequested: () => mcpFullContextRequestsCounter.add(1),
    // docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 5 — TOON_ENCODING_ENABLED,
    // resolved once here at the composition root (architecture rule 13),
    // mirroring compactFactContextEnabled's wiring immediately above.
    toonEncodingEnabled: mcpServerConfig.toonEncodingEnabled,
    // docs/plans/plan-axi-mcp-adaptation.md Phase 3 — the real
    // `ToonEncoderPort` implementation (mcp-server/'s own `toonEncoder`),
    // wired here at the composition root per rule 5, never constructed
    // inside mcp-server/'s own app/adapters layers.
    toonEncoder,
    onResponseFormatOutcome: (format: ResponseFormat, outcome: ResponseFormatOutcome) =>
      mcpResponseFormatRequestsCounter.add(1, { format, outcome }),
    onFetchOutcome: (refType: string, outcome: string, durationMs: number) =>
      mcpFetchDurationHistogram.record(durationMs, { ref_type: refType, outcome }),
    // plan-rag-gaps-2026-12 Phase 3: knowhow://projects. ProjectAdmin.list is the store's listProjects, so the read-only
    // store the runtime already holds backs it; PROJECTS_ENABLED off reports `unavailable`, never an empty list.
    projectCatalog: createProjectCatalog({
      enabled: projectsConfig.enabled,
      admin: { list: (tenantId) => projectsRuntime.store.listProjects(tenantId) },
      // eslint-disable-next-line no-console
      warn: (event, fields) => console.warn(event, fields),
    }),
    projectsResourceMinAccessLevel: mcpServerConfig.projectsResourceMinAccessLevel,
    // spec-mcp-server.md "knowhow_sources": every visibility decision is inside this adapter and the coverage reader.
    sourceCatalog: createSourceCatalog({
      coverage: new PgSourceCoverageReader(pools, tenantResolver),
      health: (tenantId) => new ListConnectorHealth({ syncStateStore }).execute(tenantId),
      instances: () => projectsRuntime.instanceSource.list(),
      projects: { enabled: projectsConfig.enabled, list: (tenantId) => projectsRuntime.store.listProjects(tenantId) },
      containerPolicies: { list: (tenantId) => containerIndexingPolicyStore.list(tenantId) },
    }),
    onProjectsResourceRead,
    onStrictScopeRejected: () => searchAnnotationHooks.onStrictScope("rejected_invalid"),
    onVisibilityRead: onMemoryVisibilityRead,
    onViewerMissing: (surface: (typeof MEMORY_SURFACES)[number], reason: "wire_viewer_rejected" | "groups_without_member") => memoryInstruments.viewerMissing.add(1, { surface, reason }),
    ...(agentNotesConfig.mcpWriteEnabled
      ? {
          memoryWrite: createMemoryWritePort({ useCases: agentNotesUseCases, limiters: agentNotesLimiters, metrics: agentNotesTelemetry.metrics, logger: consoleNotesLogger, onVisibilityRead: onMemoryVisibilityRead }),
          reflect: reflectUseCase,
          onReflectDenied: reflectInstruments.onDenied,
          onReflectInvalid: reflectInstruments.onInvalid,
          // eslint-disable-next-line no-console
          reflectLog: (event: string, fields: Record<string, unknown>, level?: "info" | "warn") => console[level ?? "info"](event, fields),
          onMemoryToolCall: memoryToolInstruments.onCall,
          onMemoryToolDuration: memoryToolInstruments.onDuration,
          // eslint-disable-next-line no-console
          memoryLog: (level: "warn" | "error", event: string, fields: Record<string, unknown>) => console[level](event, fields),
        }
      : {}),
    // eslint-disable-next-line no-console
    auditLog: (event: string, fields: Record<string, unknown>) => console.info(event, fields),
  };

  const { server: mcpHttpServer } = createMcpServer(mcpServerDeps, {
    readinessCheck: async () => {
      try {
        await pools.default.query("SELECT 1");
        return true;
      } catch {
        return false;
      }
    },
  });

  const mcpServerPort = mcpServerConfig.port ?? DEFAULT_MCP_SERVER_PORT;
  mcpHttpServer.listen(mcpServerPort);

  // d.11 — wiki/'s HTTP surface (freeze #6, docs/plans/plan-phase-6.md "7.
  // The HTTP edge + WikiRequestResolver"): the final module wired into this
  // composition root.
  //
  // identity/'s WikiIngressStore + WikiRequestResolver, against the SAME
  // default pool every other identity/ adapter uses (identity/ resolution
  // must work before a tenant context exists, never a per-tenant pool) —
  // mirrors EXACTLY how d.2 above constructs apiKeyStore/apiKeyResolver for
  // mcp-server/'s own request edge.
  const wikiIngressStore = new PgWikiIngressStore(pools.default);
  const wikiRequestResolver: IdentityResolver = new WikiRequestResolver(wikiIngressStore, tenantResolver);

  // wiki/'s own Postgres adapter (StructureStore) — same (pool map,
  // TenantResolver) constructor convention as every other module's own
  // Postgres adapter (architecture rule 5).
  const wikiStructureStore = new PgStructureStore(pools, tenantResolver);

  // wiki/'s ONLY LLM path is enrichment/'s PageSynthesizer arm (seam N) —
  // the SAME `enricher` (`LlmEnricher`) instance already constructed at d.5
  // above, which implements Enricher/QueryRewriter/PageSynthesizer on one
  // class; wiki/ has no llm-provider/ edge of its own, so no new ChatModel-
  // adjacent construction happens here, only a new consumer reference.
  const pageSynthesizer = enricher;

  // wiki/app's WikiContent use cases (GetPage/GetStructureTree/Search),
  // injecting the SAME search/app Search/GetRelated instances already
  // constructed at d.9/d.10 above — never duplicate constructions.
  //
  // ObserveStructure/ReconcileStructure/ApproveStructureChange/
  // RejectStructureChange/EvaluateGoLiveReadiness (wiki/'s background/admin
  // use cases, which also depend on search/'s Inventory port) are NOT wired
  // into this request-serving composition root — no interval-scheduler
  // adapter exists yet for wiki/ (unlike indexing/'s RaptorScheduler/
  // CommunityDetectionScheduler), so an automatic periodic loop for them is
  // still left for a later stage. Their operator-facing entry point IS
  // built, though (plan-compliance gap-fix, spec-wiki.md FR9 — "v1 is a
  // plain admin action (list pending + inspect diff JSON)"): see
  // apps/server/src/tooling/wiki-admin-cli.ts ("wiki:admin" root script),
  // which wires all six against the SAME PgStructureStore/PgIndexQuery/
  // AgeGraphStore/Inventory-port construction as this file, as its own
  // small, separate composition root (mirroring run-migrations-cli.ts/
  // lint-schema-rls.ts's existing "standalone ops script, own wiring"
  // convention) — not through this HTTP-serving `main()`.
  // A restricted-sources page is otherwise invisible: a spike with no policy
  // change points at a missing container-policy stamp (stamping/backfill bug).
  const onWikiRestricted = createWikiRestrictedRecorder(metrics.getMeter("@knowhow/wiki"));
  const wikiGetPage = new WikiGetPage({
    structureStore: wikiStructureStore,
    search: searchUseCase,
    getRelated: getRelatedUseCase,
    pageSynthesizer,
    onRestricted: onWikiRestricted,
  });
  const wikiGetStructureTree = new WikiGetStructureTree({ structureStore: wikiStructureStore });
  const wikiSearchUseCase = new WikiSearch({ search: searchUseCase });

  // docs/plans/plan-complete-wiki.md Phase 3 — wiki/app's own `Answer` use
  // case, delegating to the SAME `synthesizeAnswerUseCase` (search/app
  // SynthesizeAnswer) constructed at d.9 above. `SynthesizeAnswer` now
  // resolves each citation's fact_context itself from the one `Search` call
  // it already makes (answer.ts's own header comment), so this use case has
  // no `Search` dependency of its own to wire.
  const wikiAnswerUseCase = new WikiAnswer({ answer: synthesizeAnswerUseCase });

  // wiki/adapters/http's two token-bucket rate limiters
  // (WIKI_RATE_LIMIT_CAPACITY/_REFILL_PER_SEC and
  // WIKI_ANSWER_RATE_LIMIT_CAPACITY/_REFILL_PER_SEC — wiki.config.ts), wired
  // here rather than left for `createWikiServer`'s own fallback construction
  // (architecture rule 5 — wiring, including which config values reach which
  // adapter, happens at the composition root, not inside the adapter
  // itself). Falls back to `@knowhow/wiki`'s own shipped defaults when the
  // corresponding env var is unset, matching this file's env-var-to-wiring
  // convention elsewhere (e.g. `wikiHttpPort` below) and leaving behavior
  // unchanged from the pre-existing hardcoded-default behavior when nothing
  // is overridden.
  const wikiRateLimiter = new WikiTokenBucketRateLimiter({
    capacity: wikiConfig.rateLimit.capacity ?? WIKI_DEFAULT_RATE_LIMIT_CAPACITY,
    refillPerSecond: wikiConfig.rateLimit.refillPerSecond ?? WIKI_DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
  });
  const wikiAnswerRateLimiter = new WikiTokenBucketRateLimiter({
    capacity: wikiConfig.answerRateLimit.capacity ?? WIKI_DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
    refillPerSecond: wikiConfig.answerRateLimit.refillPerSecond ?? WIKI_DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  });

  const wikiServerDeps: WikiServerDeps = {
    getPage: wikiGetPage,
    getStructureTree: wikiGetStructureTree,
    search: wikiSearchUseCase,
    answer: wikiAnswerUseCase,
    structureStore: wikiStructureStore,
    wikiIngressStore,
    identityResolver: wikiRequestResolver,
    onVisibilityRead: (surface) => onMemoryVisibilityRead(surface, "none"),
    // WIKI_ANSWER_SYNTHESIS_ENABLED (Phase 3) — boot-time kill switch,
    // default `false` until manually verified in a real environment
    // ("Compatibility & rollout").
    answerSynthesisEnabled: wikiConfig.answerSynthesisEnabled,
    rateLimiter: wikiRateLimiter,
    answerRateLimiter: wikiAnswerRateLimiter,
  };

  const { server: wikiHttpServer } = createWikiServer(wikiServerDeps, {
    readinessCheck: async () => {
      try {
        await pools.default.query("SELECT 1");
        return true;
      } catch {
        return false;
      }
    },
  });

  const wikiHttpPort = wikiConfig.port ?? DEFAULT_WIKI_HTTP_PORT;
  wikiHttpServer.listen(wikiHttpPort);

  // d.11b — docs/plans/plan-complete-wiki.md Phase 6: `RunConfluenceExport`
  // (Phase 5) + its own interval scheduler, wired at the composition root —
  // Phase 5 built the use case and its ports but deliberately left this
  // wiring for this phase (see run-confluence-export.ts's own header
  // comment: "the composition root, a later phase, constructs instances").
  // Gated on `wikiConfig.confluenceExport.enabled`
  // (`WIKI_CONFLUENCE_EXPORT_ENABLED`, default `false` — "Compatibility &
  // rollout": ships behind a kill switch). When disabled, main.ts constructs
  // neither `RunConfluenceExport` nor its scheduler, NOR (this phase's own
  // gap-fix) Phase 4's `ConfluenceExportConfigAdminService`/its three
  // accounts/app wrapper use cases — administering a tenant's export config
  // needs the SAME `WikiConfluenceExportCredentialCipher` (to store the
  // encrypted API token), so it structurally cannot be offered independently
  // of this gate. `wiki-admin-cli.ts`'s `export-confluence` command carries
  // the identical gate for the same reason.
  //
  // `createWikiConfluenceExportConfigForHttp`/`updateWikiConfluenceExportConfigForHttp`/
  // `disableWikiConfluenceExportConfigForHttp` are declared here (hoisted
  // above this block) rather than inline, because `accountsServerDeps`
  // (`accountsConfig.transportEnabled`'s own later block) needs to reference
  // them regardless of whether they end up populated — same
  // `let ... ; if (...) { x = ... }` shape.
  let createWikiConfluenceExportConfigForHttp: CreateWikiConfluenceExportConfig | undefined;
  let updateWikiConfluenceExportConfigForHttp: UpdateWikiConfluenceExportConfig | undefined;
  let disableWikiConfluenceExportConfigForHttp: DisableWikiConfluenceExportConfig | undefined;
  if (wikiConfig.confluenceExport.enabled && wikiConfig.confluenceExport.encryptionKey !== undefined) {
    const wikiConfluenceExportMeter = metrics.getMeter("@knowhow/wiki");
    const wikiConfluenceExportSchedulerTicksCounter = wikiConfluenceExportMeter.createCounter("wiki_confluence_export_scheduler_ticks_total", {
      description:
        "ConfluenceExportScheduler tick heartbeat — increments every tick unconditionally, even with zero active tenants or a tick skipped for already being in flight, so a stalled scheduler is distinguishable from an idle-but-healthy one",
    });
    // docs/plans/plan-complete-wiki.md Phase 5's "Observability & rollback" —
    // wires `RunConfluenceExport`'s `onPageOutcome`/`onRunOutcome` callbacks
    // (app/run-confluence-export.ts) to real OTel counters, the SAME
    // optional-callback convention `search_answer_synthesis_total` already
    // established above for `SynthesizeAnswer.onOutcome`. `reason` is only
    // attached on `outcome="failed"` (run-confluence-export.ts's own
    // `ConfluenceExportPageFailureReason` doc comment records why this
    // reuses the REAL `ConfluenceWriteErrorKind` values rather than the
    // plan prose's non-existent `malformed_response` category).
    const wikiConfluenceExportPagesTotalCounter = wikiConfluenceExportMeter.createCounter("wiki_confluence_export_pages_total", {
      description:
        "RunConfluenceExport per-node outcomes, labeled by outcome (created|updated|skipped_version_conflict|failed) and, on failed, by reason (auth|rate_limited|transient|permanent|unknown)",
    });
    const wikiConfluenceExportRunsTotalCounter = wikiConfluenceExportMeter.createCounter("wiki_confluence_export_runs_total", {
      description: "RunConfluenceExport top-level run outcomes, labeled by outcome (completed|run_failed|already_running)",
    });

    const confluenceExportConfigStore = new PgConfluenceExportConfigStore(pools, tenantResolver);
    const confluenceExportCredentialCipher = new WikiConfluenceExportCredentialCipher({ key: wikiConfig.confluenceExport.encryptionKey });
    const confluenceExportPageMapStore = new PgConfluenceExportPageMapStore(pools, tenantResolver);

    // Phase 4 gap-fix — `ConfluenceExportConfigAdminService` (the concrete
    // `ConfluenceExportConfigAdmin` `accounts/app`'s three thin wrappers
    // depend on) was exported from `@knowhow/wiki`'s barrel but never
    // actually constructed anywhere; the three accounts/app wrapper use
    // cases below feed `accountsServerDeps` further down this file (inside
    // `accountsConfig.transportEnabled`'s block), which is where the
    // `/api/accounts/wiki/confluence-export-config*` routes actually read
    // them. Reuses the SAME `confluenceExportConfigStore`/
    // `confluenceExportCredentialCipher`/`confluenceExportPageMapStore`
    // instances constructed immediately above for `RunConfluenceExport` —
    // never a second construction of any of the three.
    const confluenceExportConfigAdmin = new ConfluenceExportConfigAdminService({
      confluenceExportConfigStore,
      confluenceExportCredentialCipher,
      confluenceExportPageMapStore,
    });
    createWikiConfluenceExportConfigForHttp = new CreateWikiConfluenceExportConfig({ confluenceExportConfigAdmin });
    updateWikiConfluenceExportConfigForHttp = new UpdateWikiConfluenceExportConfig({ confluenceExportConfigAdmin });
    disableWikiConfluenceExportConfigForHttp = new DisableWikiConfluenceExportConfig({ confluenceExportConfigAdmin });

    // Reuses the SAME real `wikiGetPage`/`wikiGetStructureTree` instances
    // already constructed above for the `/wiki` HTTP surface — never a
    // second construction (this file's own established convention
    // throughout: every module's use cases are built exactly once and
    // shared across every consumer that needs them).
    const confluenceExportWikiContent: Pick<WikiContent, "getPage" | "getStructureTree"> = {
      getPage: (ref, queryContext) => wikiGetPage.execute(ref, queryContext),
      getStructureTree: (queryContext) => wikiGetStructureTree.execute(queryContext),
    };

    const createConfluenceWriteClient: CreateConfluenceWriteClient = (config) =>
      new ConfluenceWriteClient({
        baseUrl: config.baseUrl,
        apiToken: config.apiToken,
        isAllowedBaseUrl: isAllowedConfluenceBaseUrlInProduction(wikiConfig.confluenceExport.allowPrivateNetwork),
        timeoutMs: wikiConfig.confluenceExport.requestTimeoutMs,
      });

    const runConfluenceExport = new RunConfluenceExport({
      confluenceExportConfigStore,
      confluenceExportCredentialCipher,
      confluenceExportPageMapStore,
      structureStore: wikiStructureStore,
      wikiContent: confluenceExportWikiContent,
      createWriteClient: createConfluenceWriteClient,
      onPageOutcome: (outcome) =>
        wikiConfluenceExportPagesTotalCounter.add(1, outcome.kind === "failed" ? { outcome: outcome.kind, reason: outcome.reason } : { outcome: outcome.kind }),
      onRunOutcome: (outcome) => wikiConfluenceExportRunsTotalCounter.add(1, { outcome }),
      onVisibilityRead: (surface) => onMemoryVisibilityRead(surface, "none"),
    });

    // Cross-tenant tenant discovery for the scheduler's own per-tick "lists
    // tenants with an active confluence_export_config row" step
    // (confluence-export-scheduler.ts's own header comment for the full
    // reasoning: unlike indexing/'s RaptorScheduler/CommunityDetectionScheduler,
    // this scheduler has no static, config-driven tenant-id list to run
    // against — wiki/'s own per-tenant `active` config column IS the
    // eligibility signal). `ConfluenceExportConfigStore.listActiveTenantIds`
    // is a single bulk query (a SECURITY DEFINER Postgres function —
    // migrations/0008_create_confluence_export_config_active_tenant_ids_fn.sql
    // — bypassing this table's own FORCE ROW LEVEL SECURITY for this
    // legitimate cross-tenant read), not the N+1 this used to be: a
    // cross-tenant `TenantLister.listCreatedBefore` enumeration of EVERY
    // tenant in the system, one sequential per-tenant `findByTenantId` round
    // trip each.
    const confluenceExportScheduler = new ConfluenceExportScheduler({
      intervalMs: wikiConfig.confluenceExport.intervalMs,
      listActiveTenantIds: () => confluenceExportConfigStore.listActiveTenantIds(),
      runConfluenceExport,
      onTick: () => {
        wikiConfluenceExportSchedulerTicksCounter.add(1);
      },
      onTenantError: (tenantID, error) => {
        // eslint-disable-next-line no-console
        console.error("wiki: Confluence export failed for tenant", { tenantID, error });
      },
    });
    confluenceExportScheduler.start();
  }

  // d.12 — the agent-skill download server: no ports into any module.
  const { server: skillsHttpServer } = createSkillsServer(skillsConfig);
  // A bind failure (e.g. EADDRINUSE) arrives as an 'error' event; without this
  // listener it would crash every other surface in the process.
  skillsHttpServer.on("error", (error) => {
    // eslint-disable-next-line no-console
    console.error("skills: transport failed after starting — surface disabled", error);
  });
  skillsHttpServer.listen(skillsConfig.port ?? DEFAULT_SKILLS_HTTP_PORT);

  // d.13 — accounts/'s HTTP transport; extracted into wireAccountsHttpTransport
  // (below main()) to keep this function's own cognitive complexity down
  // (SonarQube S3776) — see that function's doc comment for the full
  // rationale. The function itself checks `accountsConfig.transportEnabled`
  // and no-ops when it's off, so this call is unconditional.
  // projects/ Phase 5: the management plane, flag-gated (undefined when PROJECTS_ENABLED is off).
  const projectsManagement = composeProjectsManagement({
    config: projectsConfig,
    store: projectsRuntime.store,
    containerPolicyAdmin: containerIndexingPolicyStore,
    syncState: { forget: (tenantId, instance, key) => new ForgetContainerSyncState({ syncStateStore }).execute(tenantId, instance, key) },
    github: projectsGithub,
    credentialed: projectsCredentialed,
    // R14: a replaced credential clears the container's quarantine; the next scheduled tick retries it.
    syncRetrier: { retry: async (tenantId, instance, key) => void (await clearConnectorQuarantine.execute(tenantId, instance, key)) },
    isSupportedSource: (source) => projectsSupportedSources.has(source),
    purgers: new Map<string, SourceDocumentPurger>([
      [
        "confluence",
        new ConfluenceDocumentPurger({
          listRefs: (tenantId, source) => documentStore.listDocumentRefs(tenantId, source),
          deleteDocument: (tenantId, source, sourceID) => new DeleteDocument({ tenantResolver, documentStore }).execute(tenantId, source, sourceID),
        }),
      ],
      [
        "github",
        new GitHubIssuesDocumentPurger({
          listRefs: (tenantId, source) => documentStore.listDocumentRefs(tenantId, source),
          deleteDocument: (tenantId, source, sourceID) => new DeleteDocument({ tenantResolver, documentStore }).execute(tenantId, source, sourceID),
        }),
      ],
      [
        "slack",
        new SlackDocumentPurger({
          listRefs: (tenantId, source) => documentStore.listDocumentRefs(tenantId, source),
          deleteDocument: (tenantId, source, sourceID) => new DeleteDocument({ tenantResolver, documentStore }).execute(tenantId, source, sourceID),
        }),
      ],
      [
        "code",
        new CodeDocumentPurger({
          listFiles: (tenantId, repo, branch) => documentStore.listCodeContainerFiles(tenantId, repo, branch),
          deleteDocument: (tenantId, source, sourceID) => new DeleteDocument({ tenantResolver, documentStore }).execute(tenantId, source, sourceID),
          envShares: (tenantId, repo, branch) =>
            toCodeInstanceConfigs(connectorsConfig.code.instances).some((i) => i.tenantId === tenantId && i.containers.some((c) => c.repo === repo && c.branch === branch)),
        }),
      ],
    ]),
    discovery: new CodeGitRepoDiscovery(),
    allowedRoots: allowedRootsFor(codeRootsConfig),
    realpath,
    isValidGlob: isValidGlobPattern,
    envClaims: () => envContainerClaims,
    isShadowed: projectsRuntime.isShadowed,
    health: (tenantId) => new ListConnectorHealth({ syncStateStore }).execute(tenantId),
    metrics: createProjectsMetrics(metrics.getMeter("@knowhow/projects")),
    // eslint-disable-next-line no-console
    logger: { warn: (event, fields) => console.warn(`projects: ${event}`, fields) },
  });
  const ssoMeter = metrics.getMeter("@knowhow/accounts");
  const ssoPorts = guardSso(ssoLoaded.plugin ?? NOOP_SSO, {
    metrics: {
      calls: ssoMeter.createCounter("knowhow.accounts.sso.provider.calls"),
      duration: ssoMeter.createHistogram("knowhow.accounts.sso.provider.duration_ms", { unit: "ms" }),
    },
  });
  registerSsoPluginInfo(ssoMeter, ssoLoaded.manifest, SSO_PLUGIN_API_VERSION);
  startSsoAttemptPurge(ssoLoaded.plugin?.purgeExpiredAttempts?.bind(ssoLoaded.plugin), ssoMeter);
  startAuditTick(ssoLoaded.plugin?.audit?.tick.bind(ssoLoaded.plugin.audit), ssoMeter);
  await wireAccountsHttpTransport({
    sso: { ...ssoPorts, available: ssoLoaded.plugin !== null, redirectBaseUrl: ssoPluginConfig.redirectBaseUrl, ...(ssoLoaded.plugin?.directory && { directory: ssoLoaded.plugin.directory }), ...(ssoLoaded.plugin?.audit && { audit: ssoLoaded.plugin.audit }) },
    projectsManagement,
    conventionRuleAdmin: conventionsRuntime.ruleAdmin,
    accountsConfig,
    clearConnectorQuarantine,
    activity:
      syncActivity && queryActivity
        ? {
            listSyncActivity: new ListSyncActivity(syncActivity),
            queryActivity,
            getIndexingActivity: new GetIndexingActivity({ tenantResolver, reader: new PgIndexingActivityReader(pools, tenantResolver) }),
          }
        : undefined,
    conflictAdmin,
    createWikiConfluenceExportConfigForHttp,
    disableWikiConfluenceExportConfigForHttp,
    documentStatusStore,
    documentStore,
    enrichmentLayerConfigAdmin,
    containerIndexingPolicyAdmin: containerIndexingPolicyStore,
    getTotalCost,
    getUsageSummary,
    getWebhookContainerHealth,
    identityConfig,
    identityMeter,
    listUsageEntries,
    oauthClientStore,
    oauthTokenVerifier,
    pools,
    pushInboxStore,
    redeliverParkedEvents,
    retryConnectorSync,
    syncStateStore,
    tenantResolver,
    updateWikiConfluenceExportConfigForHttp,
    agentKeyIssuer,
    agentKeyLister,
    agentKeyRevoker,
    agentNotesEnabled: agentNotesConfig.enabled,
    groups: { maxGroupsPerMember: agentNotesConfig.maxGroupsPerMember },
    memoryCosting: memoryCosting.http,
    ...(agentNotesConfig.enabled && {
      agentNotesAdmin: {
        purgeMemberNotes: {
          execute: async ({ tenantId, targetUserId }) => {
            // System actor: private notes only, org notes stay. Anything short of a complete queueing fails so the removal reports it and a retry finishes.
            const r = await agentNotesUseCases.forgetAll.execute({ tenantId, authorUuid: targetUserId, confirm: true, privateOnly: true });
            if (!r.ok) throw new Error(`member note purge failed: ${r.error.kind}`);
            if (r.value.remaining === true) throw new MemberNotePurgeIncompleteError(r.value.requested);
          },
        },
        deleter: { deleteByRef: (tenantId, sourceId) => new RuntimeNotePusher(ingestSourcedPushEvent, () => new Date()).push(tenantId, { type: "delete", sourceId }) },
      },
    }),
    webhookContainerAdmin,
    webhookContainerStore,
    webhookTokenIssuer,
    webhookTokenLister,
    webhookTokenRevoker,
    wikiConfig,
    wikiStructureStore,
  });

  // d.14 — packages/admin's static-file server (docs/adr/0005); extracted
  // into wireAdminStaticServer below so its own gating/try-catch doesn't
  // count against main()'s cognitive complexity (SonarQube S3776).
  wireAdminStaticServer(adminConfig, accountsConfig);

}

// Entry-point guard: run the composition root only when this file is
// executed directly (`node dist/main.js` / `tsx src/main.ts`), not when
// imported (e.g. by a future test).
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    await main();
  } catch (error: unknown) {
    // eslint-disable-next-line no-console
    console.error("fatal: composition root failed to boot", error);
    // process.exit, not process.exitCode: a boot failure can strike AFTER
    // earlier wiring steps already bound listeners (mcpHttpServer.listen,
    // wikiHttpServer.listen above) — those sockets keep the event loop
    // alive, so a pending exit code alone would leave this process serving
    // a half-booted subset forever instead of dying and being restarted.
    process.exit(1);
  }
}

export { main };
