/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The metric callbacks the HTTP edge emits (R21). The module never imports OpenTelemetry; `apps/server` builds the
// instruments (architecture rule 13) and passes this plain object in. Every label set is a closed enum.

import type { NoteVisibility } from "./types.js";

/** Closed enum for the `visibility` label; `unknown` is a forget of a note not (yet) indexed. */
export type MetricVisibility = NoteVisibility | "unknown";

export type RejectedReason =
  | "validation"
  | "unknown_field"
  | "too_large"
  | "unsupported_media_type"
  | "invalid_json"
  | "possible_secret"
  | "capture_disabled"
  | "disputed_not_found"
  | "unauthenticated"
  | "tenant_unusable"
  | "limit_reached"
  | "inbox_backlog"
  | "unavailable"
  | "not_found"
  | "pending"
  | "rate_limited"
  | "method_not_allowed"
  | "internal";

/** Closed enums for the share-transition metric; `refused` is a tripwire/render-invariant refusal. */
export type ShareDirection = "share" | "unshare" | "share_group" | "unshare_group" | "retarget_group";
export type ShareResult = "applied" | "noop" | "refused" | "not_found" | "pending" | "unavailable";

/** Closed enums for the expiry-sweep metrics. */
export type ExpirySweepOutcome = "ok" | "partial" | "error";
export type ForgetAllOutcome = "ok" | "partial" | "denied" | "error";
/** `list_failed` = the tenant listing threw; `skipped_overlap` = a tick found the previous one still running. */
export type ExpiryTickOutcome = "ok" | "list_failed" | "skipped_overlap";
export type ExpiryDeferReason = "inbox_full" | "batch_cap";
export type ExpiryErrorStage = "catalog" | "backlog" | "push";
export type ExpiryTickErrorWhere = "tenant" | "list";
/** `member_removal` is the system purge of a removed member's private notes (R15); `user` is a caller-driven forget-all. */
export type ForgetAllSource = "user" | "member_removal";
export type TtlFallbackReason = "error" | "out_of_range";
export type TtlSource = "explicit" | "tenant" | "default" | "none";
/** Who asked for a bulk operation; a log field only, never a metric label. */
export type WriteVia = "http" | "mcp" | "member_removal";

export interface NotesMetrics {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  accepted(visibility: NoteVisibility): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  forgotten(visibility: MetricVisibility): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  rejected(reason: RejectedReason): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  shared(direction: ShareDirection, result: ShareResult): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  rateLimited(scope: "credential" | "member" | "tenant" | "ip"): void;
  limitReached(scope: "tenant" | "author"): void;
  inboxBacklog(): void;
  secretRejected(): void;
  /** One count per accepted note whose key starts with `capture/` (D6: accepts only; proposals and rejects are never reported). No labels. */
  captureAccepted(): void;
  /** The capture kill-switch setting could not be read (the write is refused, fail closed): distinguishes a store fault from an admin switching capture off. No labels. */
  captureSettingFailed(): void;
  /** `source` separates a failing user request from a failing expiry sweep (default `request`). */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  pushError(source?: "request" | "sweep"): void;
  disputesWritten(): void;
  anchoredWritten(): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  forgetAll(outcome: ForgetAllOutcome, source: ForgetAllSource): void;
  /** Deletes one forget-all call queued (0 included), to spot a mass delete or a runaway client. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  forgetAllRequested(notes: number): void;
  /** Not-yet-indexed upserts a forget-all dropped from the inbox. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  forgetAllPendingDropped(count: number): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  ttlApplied(source: TtlSource): void;
  /** A tenant TTL setting was ignored (fail-closed to the env default). */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  ttlFallback(reason: TtlFallbackReason): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  expiryTick(outcome: ExpiryTickOutcome): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  expiryTickError(where: ExpiryTickErrorWhere): void;
  /** Heartbeat: Unix seconds at the end of every tick that ran. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  expiryLastTick(unixSeconds: number): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  expiryDeferred(reason: ExpiryDeferReason): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  expiryError(stage: ExpiryErrorStage): void;
  expirySweepRun(outcome: ExpirySweepOutcome): void;
  expirySweepDuration(seconds: number): void;
  /** One count per note a sweep queued for deletion. */
  expired(visibility: NoteVisibility): void;
  /** Lets the sampled gauges (`note_count`) know which tenants were recently active in this process. */
  tenantSeen(tenantId: string): void;
}

export const noopNotesMetrics: NotesMetrics = {
  accepted: () => undefined,
  forgotten: () => undefined,
  rejected: () => undefined,
  shared: () => undefined,
  rateLimited: () => undefined,
  limitReached: () => undefined,
  inboxBacklog: () => undefined,
  secretRejected: () => undefined,
  captureAccepted: () => undefined,
  captureSettingFailed: () => undefined,
  pushError: () => undefined,
  disputesWritten: () => undefined,
  anchoredWritten: () => undefined,
  forgetAll: () => undefined,
  forgetAllRequested: () => undefined,
  forgetAllPendingDropped: () => undefined,
  ttlApplied: () => undefined,
  ttlFallback: () => undefined,
  expiryTick: () => undefined,
  expiryTickError: () => undefined,
  expiryLastTick: () => undefined,
  expiryDeferred: () => undefined,
  expiryError: () => undefined,
  expirySweepRun: () => undefined,
  expirySweepDuration: () => undefined,
  expired: () => undefined,
  tenantSeen: () => undefined,
};

// Observations job metrics (spec-shared-memory.md P5-D9 "Metrics"). Closed enums, no tenant or note label.
export type ObservationRunOutcome = "completed" | "budget_stopped" | "error" | "skipped_disabled" | "skipped_interval";
export type ObservationGroupResult = "written" | "skipped_unchanged" | "deleted" | "rejected" | "refused_visibility" | "discarded" | "truncated";
export type ObservationDropReason = EvidenceDropReasonLabel | "owner_gone" | "visibility_changed" | "group_gone";
type EvidenceDropReasonLabel = "forgotten" | "disputed" | "expired";
export type ObservationRejectReason = "schema" | "secret" | "injection" | "size" | "evidence";
/** Where a run failed, for `memory_observations_stage_errors_total` and the `run_failed` log. */
export type ObservationStage = "settings" | "corpus" | "beliefs_list" | "grouping" | "upsert" | "delete" | "recorder";
export type ObservationCallSite = "observations_grouping" | "observations_belief";

/** `agent_notes_group_reconcile_total{outcome}` (plan-memory-groups.md G3): one count per tenant run of the orphaned-group-note hygiene job. */
export type GroupReconcileOutcome = "ok" | "partial" | "error";
export interface GroupReconcileMetrics {
  run(outcome: GroupReconcileOutcome): void;
  /** Notes rewritten from `group` to `private` (a count, never per group). */
  reverted(count: number): void;
  /** A tick (all tenants) outcome, like the expiry scheduler. */
  tick(outcome: ExpiryTickOutcome): void;
  /** Unix seconds a tick finished (ok or list_failed): a stale value means a wedged scheduler. */
  lastTick(unixSeconds: number): void;
  /** Orphaned group notes this tenant's latest run saw and did not revert (a lower bound while a pass is partial). The gauge sums tenants; no tenant label. */
  orphansPending(tenantId: string, count: number): void;
}
export const noopGroupReconcileMetrics: GroupReconcileMetrics = { run: () => undefined, reverted: () => undefined, tick: () => undefined, lastTick: () => undefined, orphansPending: () => undefined };

export interface ObservationMetrics {
  run(outcome: ObservationRunOutcome): void;
  duration(seconds: number, outcome: ObservationRunOutcome): void;
  /** Notes in the corpus a run read (a size distribution, so a tenant outgrowing the single-pass design shows). */
  corpusSize(notes: number): void;
  /** A run (or the recorder) failed at this stage. */
  stageError(stage: ObservationStage): void;
  group(result: ObservationGroupResult): void;
  evidenceDropped(reason: ObservationDropReason, count: number): void;
  rejected(reason: ObservationRejectReason): void;
}

export const noopObservationMetrics: ObservationMetrics = {
  run: () => undefined,
  duration: () => undefined,
  corpusSize: () => undefined,
  stageError: () => undefined,
  group: () => undefined,
  evidenceDropped: () => undefined,
  rejected: () => undefined,
};
