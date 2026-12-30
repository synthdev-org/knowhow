// Barrel (architecture rule 14): the module's importable surface is exactly these names.

export { AGENT_BELIEF_ORIGIN, AGENT_BELIEFS_CONTAINER_REF, AGENT_BELIEFS_SOURCE, AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, agentNotesContextDefaults, agentNotesScopesAllowed, agentNotesVisibilityAllowed, noteScopesFor } from "./domain/scope.js";
export { InvalidNoteCursorError, type GroupDirectory, type GroupMembership, type NoteCatalog, type NoteCatalogItem, type NoteInboxStatus, type NotePendingUpserts, type NotePusher, type NoteSyncEvent, type TenantNoteSettings } from "./domain/ports.js";
export type { NoteError, NoteFields, NoteVisibility, Result, ShareTarget } from "./domain/types.js";
export { resolveGroupRef } from "./domain/group-ref.js";
export { partitionGroups, ownerOfSourceId, type BeliefGroupCandidate, type BeliefNote } from "./domain/belief-groups.js";
export { beliefSourceId, evidenceFilter, evidenceHash, parseDisputes, type EvidenceDropReason, type EvidenceNote, type EvidenceResult } from "./domain/belief-evidence.js";
export { BELIEF_HEADER_LINE, MAX_BELIEF_EVIDENCE, renderBelief, type RenderBeliefInput } from "./domain/render-belief.js";
export { validateBeliefOutput, type BeliefOutputResult, type BeliefRejectReason } from "./domain/validate-belief-output.js";
export { DEFAULT_NOTE_CAPS, type NoteCaps } from "./domain/grammar.js";

export { DEFAULT_NOTES_LIMITS, MAX_TTL_DAYS, type NotesLimits, type NotesLogger } from "./app/config.js";
export { RememberNote, type RememberInput, type RememberNoteDeps, type RememberResult } from "./app/remember-note.js";
export { ShareNote, checkRenderInvariants, shareDirection, type Audience, type ShareInput, type ShareNoteDeps, type ShareOutcome } from "./app/share-note.js";
export { ForgetNote, type ForgetInput } from "./app/forget-note.js";
export { ForgetAllNotes, type ForgetAllDeps, type ForgetAllInput, type ForgetAllResult } from "./app/forget-all-notes.js";
export { ExpireStaleNotes, type ExpireInput, type ExpireOutcome, type ExpireStaleNotesDeps } from "./app/expire-stale-notes.js";
export { ReconcileGroupNotes, type ReconcileGroupNotesDeps, type ReconcileInput, type ReconcileOutcome } from "./app/reconcile-group-notes.js";
export { GetNote, type NoteState } from "./app/get-note.js";
export { ListNotes, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, type ListNotesInput, type NoteListItem, type NoteListing } from "./app/list-notes.js";

// Adapters and the listener (Phase 3).
export { agentNotesSourcedPushSource, agentNotesSourcedPushSourceWith, RuntimeNoteInboxStatus, RuntimeNotePusher } from "./adapters/runtime/runtime-adapters.js";
export { ExpiryScheduler, nodeExpiryIntervalTick, type ExpiryScheduleOptions, type ScheduleExpiryTick, type ScheduledExpiryTick } from "./adapters/scheduler/expiry-scheduler.js";
export { GroupReconcileScheduler, nodeReconcileIntervalTick, type GroupReconcileScheduleOptions, type ScheduleReconcileTick } from "./adapters/scheduler/group-reconcile-scheduler.js";
export { ObservationsScheduler, nodeObservationsIntervalTick, type ObservationsScheduleOptions, type ObservationsTickMetrics, type ScheduleObservationsTick, type ScheduledObservationsTick } from "./adapters/scheduler/observations-scheduler.js";
export { IndexingNoteCatalog } from "./adapters/indexing/indexing-note-catalog.js";
export { MemoryCostingTtl } from "./adapters/indexing/memory-costing-ttl.js";
export { AgentKeyAuthenticator, type NotesAuthenticator, type NotesAuthResult } from "./adapters/identity/agent-key-authenticator.js";
export { TokenBucketRateLimiter, type TokenBucketConfig } from "./adapters/http/rate-limiter.js";
export { FailureLimiter } from "./adapters/http/failure-limiter.js";
export { clientIpFrom } from "./adapters/http/client-ip.js";
export { noopGroupReconcileMetrics, type GroupReconcileMetrics, type GroupReconcileOutcome } from "./domain/notes-metrics.js";
export { noopNotesMetrics, type ExpirySweepOutcome, type ForgetAllOutcome, type MetricVisibility, type NotesMetrics, type RejectedReason, type ExpiryDeferReason, type ExpiryErrorStage, type ExpiryTickErrorWhere, type ExpiryTickOutcome, type ForgetAllSource, type ShareDirection, type ShareResult, type TtlFallbackReason, type TtlSource, type WriteVia } from "./domain/notes-metrics.js";
export { createNotesServer, recordNoteError, MAX_REQUEST_BODY_BYTES, type NotesServerDeps, type NotesServerOptions } from "./adapters/http/notes-server.js";

// Observations job (Phase 5).
export { ObserveNotes, type ObserveNotesDeps, type ObserveOutcome } from "./app/observe-notes.js";
export type { BeliefModel, BeliefStore, BeliefWrite, BudgetGate, CorpusNote, GateResult, GateRun, ModelReply, NoteCorpus, ObservationSettings, ObservationSettingsSource, RunRecorder, StoredBelief } from "./domain/ports.js";
export { noopObservationMetrics, type ObservationCallSite, type ObservationDropReason, type ObservationGroupResult, type ObservationMetrics, type ObservationRejectReason, type ObservationRunOutcome, type ObservationStage } from "./domain/notes-metrics.js";
