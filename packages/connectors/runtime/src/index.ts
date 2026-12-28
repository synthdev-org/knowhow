// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches connectors/runtime/
// only through these names, never by deep-importing a file under domain/
// or (in later stages) app/ or adapters/.
//
// This barrel also exports the `app/` kernel use cases (`SyncContainer`,
// `RunDueSyncs`, `TriggerFullSync`) and the `adapters/` additions (the
// Postgres `SyncStateStore` implementation + the scheduler adapter) — the
// composition root's only door to construct any of them (rule 5, wire at the
// edge). `IntervalScheduler` (adapters/scheduler/) depends on `RunDueSyncs`
// only via a plain injected callback (see
// adapters/scheduler/interval-scheduler.ts's module doc), not a direct
// import of it, so wiring `RunDueSyncs.execute` to that callback is a
// composition-root concern, not a new edge inside this module.

// -- The Connector SPI (freeze #3) -------------------------------------------
// `DocumentFormat` is re-exported here (not redeclared — see spi.ts) so
// connector plugins, which have a module-graph edge only to
// connectors-runtime and never to indexing directly, can name it without a
// boundary-lint violation.
export type {
  Connector,
  ConnectorDescriptor,
  DocumentFormat,
  FetchRequest,
  FetchResponse,
  SourceDocument,
  SyncEvent,
} from "./domain/spi.js";

export { ConnectorError, type ConnectorErrorKind } from "./domain/connector-error.js";

// -- Sync-state domain model + port ------------------------------------------
export type { SyncState, SyncStateStore, SyncStateWrite } from "./domain/sync-state.js";

// -- Per-document status domain model + port (docs/specs/spec-manage-
// confluence-index.md Decision 2; plan-manage-confluence-index.md WP2) ------
export type {
  DocumentStatusFilter,
  DocumentStatusPage,
  DocumentStatusRow,
  DocumentStatusStore,
  ListDocumentStatusOpts as DocumentStatusStoreListOpts,
  RecordDocumentStatusAttemptInput,
} from "./domain/document-status.js";

// -- Typed domain errors (docs/specs/spec-connector-health.md Decision 3;
// plan-deliver-connector-health.md WP5) -------------------------------------
export { ConnectorContainerNotFoundError } from "./domain/errors.js";

// -- Connector health domain (docs/specs/spec-connector-health.md
// Decision 1/3/5) ------------------------------------------------------------
export { sanitizeLastError } from "./domain/sanitize-last-error.js";
export { deriveConnectorStatus, type ConnectorHealthStatus, type ConnectorHealthStatusInput } from "./domain/connector-health-status.js";

// -- Shared single-flight guard (Assumption A7's in-progress-guard pattern,
// shared by RetryConnectorSync here and connectors/webhook's
// RedeliverParkedEvents) --------------------------------------------------
export { SingleFlightGuard, type SingleFlightGuardOptions } from "./domain/single-flight-guard.js";

// -- Shared guarded-remediation skeleton (claim guard -> validate exists ->
// fire-and-forget work -> release guard), built on SingleFlightGuard above;
// same two consumers. --------------------------------------------------
export {
  runGuardedRemediation,
  type GuardedRemediationOptions,
  type GuardedRemediationResult,
} from "./domain/guarded-remediation.js";

// -- Push-inbox domain model + port (spec-webhook-connector.md "Durable
// inbox") -------------------------------------------------------------------
export {
  PARKED_NEXT_ATTEMPT_AT,
  type ClaimDueOptions,
  type PendingContainerRef,
  type PushInboxDocumentState,
  type PushInboxSourceSummary,
  type PushInboxEnqueueInput,
  type PushInboxRescheduleInput,
  type PushInboxRow,
  type PushInboxStore,
} from "./domain/push-inbox-store.js";

// -- Sourced push (spec-agent-notes.md D1-D3, R19a, R20c, R22) ----------------
export type { PushInboxDocumentStatus, PushInboxStatus } from "./domain/push-inbox-status.js";
export {
  DEFAULT_SOURCED_DRAIN_CAP,
  DEFAULT_SOURCED_ROW_TIMEOUT_MS,
  type SourcedPushSource,
} from "./domain/sourced-push-source.js";
export {
  IngestSourcedPushEvent,
  SourcedPushRejectedError,
  type IngestSourcedPushEventDeps,
  type SourcedPushRejectReason,
} from "./app/ingest-sourced-push-event.js";
export { PushInboxStatusReader, type PushInboxStatusReaderDeps } from "./app/push-inbox-status-reader.js";
export {
  PARKED_PUSH_RETENTION_MS,
  PurgeParkedPushEvents,
  type ParkedPurgePolicy,
  type PurgeParkedPushEventsDeps,
} from "./app/purge-parked-push-events.js";

// -- Pure domain policy functions ---------------------------------------------
export {
  computeNextAttemptDelayMs,
  decideOutcomeForError,
  decideOutcomeForSuccess,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  TRANSIENT_FAILURE_QUARANTINE_CEILING,
  type RetryAction,
  type RetryOutcome,
} from "./domain/retry-policy.js";

export {
  canProceedWithSweepDeletes,
  diffSweepDeletes,
  planSweepDeletes,
  type ContainerFetchOutcome,
  type SweepPlan,
} from "./domain/sweep-diff.js";

export type {
  SyncActivityEntry,
  SyncActivityReader,
  SyncActivityRecorder,
  SyncRunStart,
} from "./domain/sync-activity.js";
export { InMemorySyncActivity } from "./adapters/memory/in-memory-sync-activity.js";
export { ListSyncActivity } from "./app/list-sync-activity.js";

export { qualifySourceId } from "./domain/instance-identity.js";

export {
  InMemoryBackfillThrottle,
  type BackfillThrottle,
  type BackfillThrottleKey,
} from "./domain/backfill-throttle.js";

export {
  resolveContextDefaults,
  type ContextDefaultsOverride,
} from "./domain/fact-context-defaults.js";

// -- The fake-connector contract harness (the freeze-#3 handoff artifact) ---
export { FakeConnector, type FakeConnectorOptions, type ScriptedPage, type ScriptedStep } from "./domain/fake-connector.js";

export {
  runConnectorConformanceSuite,
  type ConformanceCursorResumeFixture,
  type ConformanceDeletionSweepFixture,
  type ConformanceErrorKindFixture,
  type ConformancePagingFixture,
  type ConformanceSuiteFixtures,
} from "./domain/conformance-suite.js";

// -- app/ — the three kernel use cases (this slice) --------------------------
// SyncContainer is the internal work unit; RunDueSyncs/TriggerFullSync are
// its two callers. Config-shaping types (ConnectorRegistry,
// ConnectorInstanceConfig, ContainerScheduleConfig, RuntimeClock) are
// exported so the composition-root wiring stage can build the values these
// use cases are constructed with. Named `RuntimeClock` (not `Clock`) to
// avoid colliding with the scheduler adapter's own `Clock` export below —
// the two are structurally identical (`{ now(): Date }`), so `SYSTEM_CLOCK`
// satisfies `RuntimeClock` directly with no adapter import needed here.
export type {
  ConnectorInstanceConfig,
  ConnectorRegistry,
  ContainerScheduleConfig,
  RandomSource,
  RuntimeClock,
  SyncMode,
} from "./app/types.js";

export { StaticConnectorInstanceSource, type ConnectorInstanceSource } from "./domain/connector-instance-source.js";

export {
  resolveContainerConfig,
  listSourceContainers,
  resolveSourceSweepIntervalMs,
  uniqueSourceTenantPairs,
  type ResolvedContainerConfig,
  type SourceContainerRef,
} from "./app/container-config.js";

export { TenantUnusableError as RuntimeTenantUnusableError } from "./app/tenant-usability.js";

export {
  SyncContainer,
  type SyncCadence,
  type SyncContainerDeps,
  type SyncContainerOptions,
  type SyncContainerOutcome,
} from "./app/sync-container.js";

export {
  runWholeSourceSweep,
  type WholeSourceSweepDeps,
  type WholeSourceSweepResult,
} from "./app/whole-source-sweep.js";

export type { SyncMetrics, SyncRunOutcome, SweepResultLabel } from "./app/sync-metrics.js";
export { RunDueSyncs, type RunDueSyncsDeps } from "./app/run-due-syncs.js";

export { TriggerFullSync, type TriggerFullSyncDeps } from "./app/trigger-full-sync.js";

export {
  ListConnectorFailingDocuments,
  type FailingDocumentSummary,
  type ListConnectorFailingDocumentsResult,
} from "./app/list-connector-failing-documents.js";
export type { ConnectorErrorClass } from "./domain/error-class.js";
export { ListConnectorHealth, type ConnectorHealthSummary, type ListConnectorHealthDeps } from "./app/list-connector-health.js";

export {
  DocumentStatusLimitExceededError,
  ListDocumentStatus,
  MAX_DOCUMENT_STATUS_LIMIT,
  type DocumentStatusSummary,
  type ListDocumentStatusDeps,
  type ListDocumentStatusOpts,
  type ListDocumentStatusPage,
} from "./app/list-document-status.js";

// -- Pull-connector remediation actions (docs/specs/spec-connector-
// health.md Decision 3; plan-deliver-connector-health.md WP5) --------------
export { RetryConnectorSync, type RetryConnectorSyncDeps, type RetryConnectorSyncResult } from "./app/retry-connector-sync.js";
export {
  ClearConnectorQuarantine,
  type ClearConnectorQuarantineDeps,
  type ClearConnectorQuarantineResult,
} from "./app/clear-connector-quarantine.js";

export { ForgetContainerSyncState, type ForgetContainerSyncStateDeps } from "./app/forget-container-sync-state.js";

// -- Push-ingestion use cases (spec-webhook-connector.md; the kernel's
// designed extension point for push producers — connectors/webhook, a later
// phase, calls IngestPushEvent; DeliverPushEvents is wired onto the
// scheduler adapter the same way RunDueSyncs already is) -------------------
export { IngestPushEvent, type IngestPushEventDeps } from "./app/ingest-push-event.js";
export { DeliverPushEvents, SCOPES_REJECTED_ERROR, VISIBILITY_REJECTED_ERROR, type DeliverPushEventsDeps } from "./app/deliver-push-events.js";

// -- Manifest-reconciliation domain model + port (plan-webhook-completion.md
// Phase 3; spec-webhook-connector.md decision log #5) -----------------------
export {
  MANIFEST_RECONCILIATION_CLAIM_LEASE_MS,
  MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
  type ManifestReconciliationEnqueueInput,
  type ManifestReconciliationRescheduleInput,
  type ManifestReconciliationRow,
  type ManifestReconciliationStore,
} from "./domain/manifest-reconciliation-store.js";

export { isQualifiedFor } from "./domain/instance-identity.js";

// -- Manifest-reconciliation use cases (plan-webhook-completion.md Phase 3
// — the narrow door connectors/webhook (Phase 4) reaches through to
// schedule a reconciliation; DeliverManifestReconciliations is wired onto
// the scheduler adapter, same pattern as DeliverPushEvents, in Phase 4) ----
export {
  EnqueueManifestReconciliation,
  type EnqueueManifestReconciliationDeps,
} from "./app/enqueue-manifest-reconciliation.js";
export {
  DeliverManifestReconciliations,
  type DeliverManifestReconciliationsDeps,
  type ReconciliationOutcome,
} from "./app/deliver-manifest-reconciliations.js";

// -- Postgres manifest-reconciliation adapter --------------------------------
export { PgManifestReconciliationStore } from "./adapters/postgres/pg-manifest-reconciliation-store.js";

// -- Postgres sync-state adapter ----------------------------------------------
export { PgSyncStateStore } from "./adapters/postgres/pg-sync-state-store.js";
export type { PgConnection, PgPool, PgPoolClient, TenantPoolMap } from "./adapters/postgres/pg-pool.js";

// -- Postgres per-document status adapter (docs/plans/plan-manage-
// confluence-index.md WP2) ---------------------------------------------------
export {
  MalformedDocumentStatusCursorError,
  PgDocumentStatusStore,
} from "./adapters/postgres/pg-document-status-store.js";

// -- Postgres push-inbox adapter ----------------------------------------------
export { PgPushInboxStore } from "./adapters/postgres/pg-push-inbox-store.js";

// -- Random adapter --------------------------------------------------------------
export { SYSTEM_RANDOM_SOURCE } from "./adapters/random/random-source.js";

// -- Scheduler adapter ---------------------------------------------------------
export { SYSTEM_CLOCK, type Clock } from "./adapters/scheduler/clock.js";
export {
  IntervalScheduler,
  nodeIntervalTick,
  type IntervalSchedulerOptions,
  type ScheduledTick,
  type ScheduleTick,
} from "./adapters/scheduler/interval-scheduler.js";
