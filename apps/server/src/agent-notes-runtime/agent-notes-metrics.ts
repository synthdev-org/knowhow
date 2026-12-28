/* eslint-disable @typescript-eslint/no-confusing-void-expression, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// OpenTelemetry instruments behind agent-notes' `NotesMetrics` (spec-agent-notes.md "Observability", R21).
// The module never imports OTel (rule 13); every instrument is created here. Label sets are closed enums,
// no tenant label anywhere: the sampled gauges are fleet aggregates (sum or max over tenants). There is no metric alerting in this repo:
// the gauges, the warn logs and the operator check in docs/ops/hosting.md are the observability.
import type { Counter as OtelCounter, Histogram, Meter } from "@opentelemetry/api";

import type { ObservationCallSite, ObservationDropReason, ObservationGroupResult, ObservationMetrics, ObservationRejectReason, ObservationRunOutcome, ObservationsTickMetrics, ObservationStage } from "@knowhow/agent-notes";
import { noopNotesMetrics, type ExpiryDeferReason, type ExpiryErrorStage, type ExpirySweepOutcome, type ExpiryTickErrorWhere, type ExpiryTickOutcome, type ForgetAllOutcome, type ForgetAllSource, type NotesMetrics, type TtlFallbackReason, type TtlSource } from "@knowhow/agent-notes";
import { MEMORY_COSTING_FIELDS, MODEL_TIERS, type ModelTier } from "@knowhow/indexing";
import type { MemoryCostingHttpMetrics, MemoryCostingOutcome, MemoryCostingRoute } from "@knowhow/accounts";
import type { BudgetJob, BudgetMetrics, BudgetStopReason } from "@knowhow/llm-usage";
import type { MemoryDeniedReason, MemoryTool, MemoryToolOutcome } from "@knowhow/mcp-server";

/** `agent_notes_expired_pending_count` reads at most this many; a value equal to it means "this many or more". */
export const EXPIRED_BACKLOG_CAP = 1000;

/** At most this many tenants are sampled per gauge callback; bounds the per-scrape cost. */
export const MAX_SAMPLED_TENANTS = 200;

export interface InboxSample {
  tenantId: string;
  pending: number;
  oldestAgeSeconds: number;
}

export interface AgentNotesTelemetry {
  metrics: NotesMetrics;
  /** `push_inbox_parked_purged_total{source}`, fed by PurgeParkedPushEvents. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  parkedPurged(source: string, count: number): void;
  /** `push_inbox_parked_purge_failures_total{source}`, fed by PurgeParkedPushEvents. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  parkedPurgeFailed(source: string): void;
  /** `agent_notes_gauge_sample_failures_total{gauge}`: a failed gauge sample otherwise looks like an empty backlog. */
  gaugeSampleFailed(gauge: "inbox" | "note_count" | "expired_backlog"): void;
  /** Debug counter: a drain tick claimed its whole per-container cap (R22). */
  tickCapped(): void;
  /** Tenants that used the edge recently in this process (bounded); the `note_count` gauge samples these. */
  recentTenants(): string[];
}

function createNotesInstruments(meter: Meter) {
  const counter = (name: string, description: string): OtelCounter => meter.createCounter(name, { description });
  const accepted = counter("agent_notes_accepted_total", "Notes accepted (202).");
  const forgotten = counter("agent_notes_forgotten_total", "Forget requests accepted.");
  const rejected = counter("agent_notes_rejected_total", "Requests rejected, by bounded reason.");
  const rateLimited = counter("agent_notes_rate_limited_total", "Requests refused by a rate limiter, by scope (credential: the notes listener, per key; member: the MCP memory tools, per member; tenant; ip).");
  const limitReached = counter("agent_notes_limit_reached_total", "New notes refused at a volume cap, by scope (tenant, author).");
  const inboxBacklog = counter("agent_notes_inbox_backlog_total", "Writes refused because the tenant's push inbox backlog was full.");
  const secretRejected = counter("agent_notes_secret_rejected_total", "Writes refused by the secret tripwire.");
  const pushError = counter("agent_notes_push_error_total", "Writes, forgets or expiry deletes that failed against the runtime or catalog, by source (request, sweep).");
  const memoryShare = counter("memory_share_total", "Memory share/unshare attempts by direction and outcome (applied, noop, refused, not_found, pending, unavailable). refused is the secret tripwire or a forbidden source; unavailable is infrastructure down.");
  const disputes = counter("agent_notes_disputes_total", "Notes written with a dispute reference.");
  const anchored = counter("agent_notes_anchored_total", "Notes written with code anchors (paths).");
  const purged = counter("push_inbox_parked_purged_total", "Parked push-inbox rows deleted past retention, by source.");
  const purgeFailed = counter("push_inbox_parked_purge_failures_total", "Parked push-inbox purge sweeps that threw, by source. A stalled purge voids the retention guarantee.");
  const sampleFailed = counter("agent_notes_gauge_sample_failures_total", "Agent-notes gauge samples that failed, by gauge (inbox, note_count).");
  const expired = counter("agent_notes_expired_total", "Notes an expiry sweep queued for deletion, by visibility.");
  const expirySweep = counter("agent_notes_expiry_sweep_total", "Expiry sweep runs, by outcome (ok, partial, error).");
  const forgetAll = counter("agent_notes_forget_all_total", "Forget-all requests, by outcome (ok, partial, denied, error) and source (user, member_removal).");
  const forgetAllPendingDropped = counter("agent_notes_forget_all_pending_dropped_total", "Not-yet-indexed upserts dropped from the inbox by forget-all.");
  const forgetAllRequested = meter.createHistogram("agent_notes_forget_all_notes_requested", {
    description: "Deletes queued per forget-all call.",
    unit: "{note}",
    advice: { explicitBucketBoundaries: [0, 1, 5, 10, 50, 100, 500, 1000] },
  });
  const ttlApplied = counter("agent_notes_ttl_applied_total", "Accepted notes by where their expiry came from (explicit ttl, tenant ttl, env default ttl, none).");
  const ttlFallback = counter("agent_notes_tenant_ttl_fallback_total", "Tenant default-TTL settings ignored (fail-closed to the env default), by reason (error, out_of_range).");
  const expiryTicks = counter("agent_notes_expiry_ticks_total", "Expiry scheduler ticks, by outcome (ok, list_failed, skipped_overlap).");
  const expiryTickErrors = counter("agent_notes_expiry_tick_errors_total", "Errors that escaped a sweep into the scheduler, by where (tenant, list).");
  const expiryDeferred = counter("agent_notes_expiry_deferred_total", "Tenant sweeps that left expired notes for a later tick, by reason (inbox_full, batch_cap).");
  const expiryErrors = counter("agent_notes_expiry_errors_total", "Expiry sweep failures, by stage (catalog, backlog, push).");
  const expiryDuration = meter.createHistogram("agent_notes_expiry_sweep_duration_seconds", {
    description: "Expiry sweep duration in seconds.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120] },
  });
  const capped = counter("agent_notes_drain_tick_capped_total", "Drain ticks where the agent-notes container hit its per-tick row cap (debug).");
  return { accepted, forgotten, rejected, rateLimited, limitReached, inboxBacklog, secretRejected, pushError, memoryShare, disputes, anchored, purged, purgeFailed, sampleFailed, expired, expirySweep, forgetAll, forgetAllPendingDropped, forgetAllRequested, ttlApplied, ttlFallback, expiryTicks, expiryTickErrors, expiryDeferred, expiryErrors, expiryDuration, capped };
}

type NotesInstruments = ReturnType<typeof createNotesInstruments>;

function seedNotesInstruments(c: NotesInstruments): void {
  const { accepted, forgotten, rateLimited, pushError, memoryShare, expired, expirySweep, forgetAll, ttlApplied, ttlFallback, expiryTicks, expiryTickErrors, expiryDeferred, expiryErrors } = c;
  // Seeded so "absent" differs from "zero"; `unknown` is a forget of a note not (yet) indexed (documented in spec-shared-memory.md finding 11).
  for (const visibility of VISIBILITIES) {
    accepted.add(0, { visibility });
    forgotten.add(0, { visibility });
  }
  forgotten.add(0, { visibility: "unknown" });
  for (const visibility of VISIBILITIES) expired.add(0, { visibility });
  for (const outcome of EXPIRY_SWEEP_OUTCOMES) expirySweep.add(0, { outcome });
  for (const outcome of FORGET_ALL_OUTCOMES) for (const source of FORGET_ALL_SOURCES) forgetAll.add(0, { outcome, source });
  for (const source of ["request", "sweep"] as const) pushError.add(0, { source });
  for (const scope of ["credential", "member", "tenant", "ip"] as const) rateLimited.add(0, { scope });
  for (const source of TTL_SOURCES) ttlApplied.add(0, { source });
  for (const reason of TTL_FALLBACK_REASONS) ttlFallback.add(0, { reason });
  for (const outcome of EXPIRY_TICK_OUTCOMES) expiryTicks.add(0, { outcome });
  for (const where of EXPIRY_TICK_ERROR_WHERES) expiryTickErrors.add(0, { where });
  for (const reason of EXPIRY_DEFER_REASONS) expiryDeferred.add(0, { reason });
  for (const stage of EXPIRY_ERROR_STAGES) expiryErrors.add(0, { stage });
  for (const direction of ["share", "unshare"] as const) for (const outcome of SHARE_OUTCOMES) memoryShare.add(0, { direction, outcome });
}

/** A "last finished at" gauge: absent until the setter runs once (a restart clears it), so alert on a stale value, not on 0. */
function createLastSeenGauge(meter: Meter, name: string, description: string): (epochSeconds: number) => void {
  let last = 0;
  meter.createObservableGauge(name, { description, unit: "s" }).addCallback((r) => {
    if (last > 0) r.observe(last);
  });
  return (epochSeconds) => {
    last = epochSeconds;
  };
}

function createRecentTenants() {
  const recent = new Set<string>();
  return {
    seen: (tenantId: string): void => {
      recent.delete(tenantId); // keep insertion order = recency
      recent.add(tenantId);
      if (recent.size > MAX_SAMPLED_TENANTS) {
        const oldest = recent.values().next().value;
        if (oldest !== undefined) recent.delete(oldest);
      }
    },
    list: (): string[] => [...recent],
  };
}

export function createAgentNotesTelemetry(meter: Meter): AgentNotesTelemetry {
  const c = createNotesInstruments(meter);
  seedNotesInstruments(c);
  const { accepted, forgotten, rejected, rateLimited, limitReached, inboxBacklog, secretRejected, pushError, memoryShare, disputes, anchored, purged, purgeFailed, sampleFailed, expired, expirySweep, forgetAll, forgetAllPendingDropped, forgetAllRequested, ttlApplied, ttlFallback, expiryTicks, expiryTickErrors, expiryDeferred, expiryErrors, expiryDuration, capped } = c;
  const expiryLastTick = createLastSeenGauge(meter, "agent_notes_expiry_last_tick_timestamp_seconds", "Unix time the expiry scheduler last finished a tick (absent until the first); a stale value means a wedged scheduler.");
  const recent = createRecentTenants();
  return {
    metrics: {
      ...noopNotesMetrics,
      forgetAll: (outcome, source) => forgetAll.add(1, { outcome, source }),
      forgetAllRequested: (notes) => forgetAllRequested.record(notes),
      forgetAllPendingDropped: (count) => forgetAllPendingDropped.add(count),
      ttlApplied: (source) => ttlApplied.add(1, { source }),
      ttlFallback: (reason) => ttlFallback.add(1, { reason }),
      expiryTick: (outcome) => expiryTicks.add(1, { outcome }),
      expiryTickError: (where) => expiryTickErrors.add(1, { where }),
      expiryLastTick,
      expiryDeferred: (reason) => expiryDeferred.add(1, { reason }),
      expiryError: (stage) => expiryErrors.add(1, { stage }),
      expirySweepRun: (outcome) => expirySweep.add(1, { outcome }),
      expirySweepDuration: (seconds) => expiryDuration.record(seconds),
      expired: (visibility) => expired.add(1, { visibility }),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      accepted: (visibility) => accepted.add(1, { visibility }),
      forgotten: (visibility) => forgotten.add(1, { visibility }),
      rejected: (reason) => rejected.add(1, { reason }),
      shared: (direction, outcome) => {
        memoryShare.add(1, { direction, outcome });
      },
      rateLimited: (scope) => rateLimited.add(1, { scope }),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      limitReached: (scope) => limitReached.add(1, { scope }),
      inboxBacklog: () => inboxBacklog.add(1),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      secretRejected: () => secretRejected.add(1),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      pushError: (source = "request") => pushError.add(1, { source }),
      disputesWritten: () => disputes.add(1),
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      anchoredWritten: () => anchored.add(1),
      tenantSeen: recent.seen,
    },
    parkedPurged: (source, count) => purged.add(count, { source }),
    parkedPurgeFailed: (source) => purgeFailed.add(1, { source }),
    gaugeSampleFailed: (gauge) => sampleFailed.add(1, { gauge }),
    tickCapped: () => capped.add(1),
    recentTenants: recent.list,
  };
}

/** `agent_key_rejected_total{reason}` for identity's AgentKeyResolver (reason: expired, revoked, unknown). */
export function createAgentKeyRejectedCounter(meter: Meter): OtelCounter {
  const c = meter.createCounter("agent_key_rejected_total", { description: "Agent keys rejected at resolve, by reason (expired, revoked, unknown)." });
  for (const reason of ["expired", "revoked", "unknown"]) c.add(0, { reason }); // seeded so absent differs from zero
  return c;
}

const MEMORY_WRITE_LABELS = ["true", "false"] as const;

/** `agent_key_resolved_total{memory_write}` for identity's AgentKeyResolver: the denominator for `agent_key_rejected_total`. */
export function createAgentKeyResolvedCounter(meter: Meter): OtelCounter {
  const c = meter.createCounter("agent_key_resolved_total", { description: "Agent keys resolved successfully, by memory_write capability." });
  for (const memory_write of MEMORY_WRITE_LABELS) c.add(0, { memory_write });
  return c;
}

/** `agent_key_issued_total{memory_write}` for accounts' IssueAgentKey: a memory_write=true issue is a privilege grant. */
export function createAgentKeyIssuedCounter(meter: Meter): OtelCounter {
  const c = meter.createCounter("agent_key_issued_total", { description: "Agent keys issued, by memory_write capability." });
  for (const memory_write of MEMORY_WRITE_LABELS) c.add(0, { memory_write });
  return c;
}

export const AGENT_KEY_REVOKE_ACTORS = ["self", "admin", "member_removal"] as const;

/** `agent_key_revoked_total{actor}` for accounts' RevokeAgentKey (self, admin) and RevokeAllAgentKeysForUser (member_removal, by keys revoked). */
export function createAgentKeyRevokedCounter(meter: Meter): OtelCounter {
  const c = meter.createCounter("agent_key_revoked_total", { description: "Agent keys revoked, by actor (self, admin, member_removal). member_removal adds the number of keys revoked." });
  for (const actor of AGENT_KEY_REVOKE_ACTORS) c.add(0, { actor });
  return c;
}

/** Counters of the member-removal and admin-delete paths, built here so every series is seeded at 0. */
export function createAccountsMemberCounters(meter: Meter): { memberRemoved: OtelCounter; notePurgeFailures: OtelCounter; keyRevokeAllFailures: OtelCounter; adminDeletes: OtelCounter } {
  const memberRemoved = meter.createCounter("accounts_member_removed_total", { description: "Members removed, by private-note cleanup result (ok, partial, error, skipped_flag_off)." });
  const notePurgeFailures = meter.createCounter("member_note_purge_failures_total", { description: "Private-note purges that threw during member removal." });
  const keyRevokeAllFailures = meter.createCounter("agent_key_revoke_all_failures_total", { description: "Revoke-all-agent-keys calls that threw during member removal." });
  const adminDeletes = meter.createCounter("memory_admin_delete_total", { description: "Admin delete-by-ref of an agent note, by outcome (ok, error)." });
  for (const notes_cleanup of ["ok", "partial", "error", "skipped_flag_off"]) memberRemoved.add(0, { notes_cleanup });
  notePurgeFailures.add(0);
  keyRevokeAllFailures.add(0);
  for (const outcome of ["ok", "error"]) adminDeletes.add(0, { outcome });
  return { memberRemoved, notePurgeFailures, keyRevokeAllFailures, adminDeletes };
}

const VISIBILITIES = ["org", "private"] as const;
const EXPIRY_SWEEP_OUTCOMES = ["ok", "partial", "error"] as const satisfies readonly ExpirySweepOutcome[];
const FORGET_ALL_SOURCES = ["user", "member_removal"] as const satisfies readonly ForgetAllSource[];
const TTL_SOURCES = ["explicit", "tenant", "default", "none"] as const satisfies readonly TtlSource[];
const TTL_FALLBACK_REASONS = ["error", "out_of_range"] as const satisfies readonly TtlFallbackReason[];
const EXPIRY_TICK_OUTCOMES = ["ok", "list_failed", "skipped_overlap"] as const satisfies readonly ExpiryTickOutcome[];
const EXPIRY_TICK_ERROR_WHERES = ["tenant", "list"] as const satisfies readonly ExpiryTickErrorWhere[];
const EXPIRY_DEFER_REASONS = ["inbox_full", "batch_cap"] as const satisfies readonly ExpiryDeferReason[];
const EXPIRY_ERROR_STAGES = ["catalog", "backlog", "push"] as const satisfies readonly ExpiryErrorStage[];
const FORGET_ALL_OUTCOMES = ["ok", "partial", "denied", "error"] as const satisfies readonly ForgetAllOutcome[];
const SHARE_OUTCOMES = ["applied", "noop", "refused", "not_found", "pending", "unavailable"] as const satisfies readonly Parameters<NotesMetrics["shared"]>[1][];
export const MEMORY_TOOLS: readonly MemoryTool[] = ["knowhow_remember", "knowhow_share", "knowhow_forget", "knowhow_my_memories"];
export const MEMORY_TOOL_OUTCOMES: readonly MemoryToolOutcome[] = ["ok", "denied", "not_found", "invalid", "unavailable", "error"];
export const MEMORY_DENIED_REASONS: readonly MemoryDeniedReason[] = ["no_capability", "no_member", "not_owner", "not_configured"];

export interface MemoryToolInstruments {
  onCall(tool: MemoryTool, outcome: MemoryToolOutcome, deniedReason?: MemoryDeniedReason): void;
  onDuration(tool: MemoryTool, seconds: number, outcome: MemoryToolOutcome): void;
}

/** `mcp_memory_tool_calls_total{tool,outcome,denied_reason}` and `mcp_memory_tool_duration_seconds{tool,outcome}`; `denied_reason` is `none` unless the call was denied. */
export function createMemoryToolInstruments(meter: Meter): MemoryToolInstruments {
  const calls = meter.createCounter("mcp_memory_tool_calls_total", { description: "Memory tool calls by tool, outcome and denial reason." });
  const duration = meter.createHistogram("mcp_memory_tool_duration_seconds", {
    description: "Memory tool call duration in seconds, by tool and outcome.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] },
  });
  for (const tool of MEMORY_TOOLS) {
    for (const outcome of MEMORY_TOOL_OUTCOMES) {
      if (outcome === "denied") for (const denied_reason of MEMORY_DENIED_REASONS) calls.add(0, { tool, outcome, denied_reason });
      else calls.add(0, { tool, outcome, denied_reason: "none" });
    }
  }
  return {
    onCall: (tool, outcome, deniedReason) => calls.add(1, { tool, outcome, denied_reason: deniedReason ?? "none" }),
    onDuration: (tool, seconds, outcome) => duration.record(seconds, { tool, outcome }),
  };
}
/** The eight read surfaces of `memory_visibility_reads_total` (spec-shared-memory.md finding 11). */
export const MEMORY_SURFACES = ["search", "fetch", "related", "list", "count", "wiki", "export", "admin"] as const;
export const MEMORY_VIEWER_KINDS = ["member", "none"] as const;
export const VIEWER_MISSING_REASONS = ["member_credential_without_member_id", "wire_viewer_rejected"] as const;
export const ENRICHMENT_BLOCKED_SOURCES = ["agent-notes", "agent-beliefs", "conventions"] as const;

export interface MemoryVisibilityInstruments {
  /** Once per request, never per arm or row; labels `surface` x `viewer_kind` only. */
  reads: OtelCounter;
  /** Labels `surface` x `reason` only. Alert on the last two reasons. */
  viewerMissing: OtelCounter;
}

/** Cross-module `memory_*` read-side counters, built at the composition root; every closed-enum series starts at 0. */
export function createMemoryVisibilityInstruments(meter: Meter): MemoryVisibilityInstruments {
  const reads = meter.createCounter("memory_visibility_reads_total", { description: "Memory read requests by surface and viewer kind (member, none)." });
  const viewerMissing = meter.createCounter("memory_viewer_missing_total", { description: "Reads served without a member viewer, by surface and reason." });
  for (const surface of MEMORY_SURFACES) {
    for (const viewer_kind of MEMORY_VIEWER_KINDS) reads.add(0, { surface, viewer_kind });
    for (const reason of VIEWER_MISSING_REASONS) viewerMissing.add(0, { surface, reason });
  }
  return { reads, viewerMissing };
}

/** `indexing_enrichment_blocked_total{source}`: a forbidden source's policy asked for LLM on; counted at the callers of applySourceLlmOverride. */
export function createEnrichmentBlockedCounter(meter: Meter): (source: string) => void {
  const c = meter.createCounter("indexing_enrichment_blocked_total", { description: "applySourceLlmOverride forced LLM enrichment off for a forbidden source (policy drift)." });
  for (const source of ENRICHMENT_BLOCKED_SOURCES) c.add(0, { source });
  return (source) => c.add(1, { source });
}

/** `indexing_policy_stamp_errors_total{scope}`: a policy re-stamp stopped early, so documents may keep a stale `llm_enrichment` until the next ingest or edit. The log carries the tenant and container; the metric never does. */
export function createPolicyStampErrorHandler(meter: Meter, log: (message: string, fields: Record<string, unknown>) => void): (error: unknown, ctx: { scope: "container" | "tenant_default" }) => void {
  const c = meter.createCounter("indexing_policy_stamp_errors_total", { description: "Indexing-policy re-stamping that stopped early, by scope (container, tenant_default). Documents may keep a stale llm_enrichment until the next ingest or edit." });
  for (const scope of ["container", "tenant_default"]) c.add(0, { scope });
  return (error, ctx) => {
    c.add(1, { scope: ctx.scope });
    log("indexing: policy stamping incomplete", { ...ctx, error: String(error) });
  };
}

/** `connectors_push_inbox_deliver_lag_seconds{source,visibility}`: receipt to successful delivery of an upsert row. */
export function createDeliverLagHistogram(meter: Meter): Histogram {
  return meter.createHistogram("connectors_push_inbox_deliver_lag_seconds", {
    description: "Seconds from push-inbox receipt to successful delivery of an upsert row, by source and visibility.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 15, 30, 60, 90, 120, 180, 300, 600] },
  });
}

/** `connectors_push_inbox_deletes_delivered_total{source,visibility}` and `connectors_push_inbox_delete_lag_seconds{source,visibility}`: receipt to DocumentIngest delete, the "queued vs erased" measure. */
export function createDeleteDeliveredInstruments(meter: Meter): (seconds: number, source: string, visibility: string) => void {
  const delivered = meter.createCounter("connectors_push_inbox_deletes_delivered_total", { description: "Delete rows delivered to DocumentIngest, by source and visibility." });
  const lag = meter.createHistogram("connectors_push_inbox_delete_lag_seconds", {
    description: "Seconds from push-inbox receipt to successful delivery of a delete row, by source and visibility.",
    unit: "s",
    advice: { explicitBucketBoundaries: [5, 15, 30, 60, 90, 120, 180, 300, 600] },
  });
  return (seconds, source, visibility) => {
    delivered.add(1, { source, visibility });
    lag.record(seconds, { source, visibility });
  };
}

export interface AgentNotesConfigInfo {
  rlsBackstop: boolean;
  /** AGENT_NOTES_MCP_WRITE_ENABLED. */
  mcpWriteEnabled?: boolean;
  viewerMode: "member_id";
  /** AGENT_NOTES_DEFAULT_TTL_DAYS is set. Only `none|set` is exported, never the number. */
  defaultTtlSet?: boolean;
}

/** `agent_notes_config_info{rls_backstop,viewer_mode}` = 1, so a dashboard can tell which build is running. */
export function registerAgentNotesConfigInfo(meter: Meter, info: AgentNotesConfigInfo): void {
  const attrs = { rls_backstop: info.rlsBackstop ? "on" : "off", mcp_write_enabled: info.mcpWriteEnabled ? "on" : "off", viewer_mode: info.viewerMode, default_ttl: info.defaultTtlSet ? "set" : "none" };
  meter.createObservableGauge("agent_notes_config_info", { description: "Constant 1; labels carry the agent-notes visibility configuration." }).addCallback((r) => r.observe(1, attrs));
}

export type SchedulerInfoState = "running" | "idle_listener_off" | "idle_expiry_off";

/** `agent_notes_expiry_scheduler_info{state}` = 1: `running`, or idle because the listener flag or the expiry flag is off, so a dashboard can tell an idle scheduler from a dead one (pair with `agent_notes_expiry_last_tick_timestamp_seconds`). */
export function schedulerInfoState(config: { enabled: boolean; expiryEnabled: boolean }): SchedulerInfoState {
  return !config.enabled ? "idle_listener_off" : !config.expiryEnabled ? "idle_expiry_off" : "running";
}

export function registerAgentNotesSchedulerInfo(meter: Meter, state: SchedulerInfoState): void {
  meter.createObservableGauge("agent_notes_expiry_scheduler_info", { description: "Constant 1; the state label says whether the expiry scheduler is running or idle because the listener or expiry flag is off." }).addCallback((r) => r.observe(1, { state }));
}

export interface AgentNotesGaugeSources {
  /** Tenants with pending agent-notes rows (cross-tenant read; the existing elevated listPendingContainerRefs path). */
  sampleInbox(): Promise<InboxSample[]>;
  /** Every tenant (the same lister the expiry scheduler walks), so a stuck tenant with no traffic is still counted after a restart. */
  listTenantIds(): Promise<string[]>;
  /** Writer-side counts of every note (private included), split by visibility. */
  noteCount(tenantId: string): Promise<Record<(typeof VISIBILITIES)[number], number>>;
  /** Expired-but-not-yet-deleted notes of a tenant: `count` is capped (see EXPIRED_BACKLOG_CAP), `oldestAgeSeconds` is 0 when none. */
  expiredBacklog(tenantId: string): Promise<{ count: number; oldestAgeSeconds: number }>;
  /** Called when a sample throws; that sample is skipped for the scrape. */
  onSampleFailed?(gauge: "inbox" | "note_count" | "expired_backlog"): void;
}

/**
 * The sampled gauges: fleet aggregates with no tenant label (a tenant id on a gauge is unbounded cardinality; the per-tenant
 * detail is the ledger and the logs). Each scrape reads at most MAX_SAMPLED_TENANTS tenants (truncation is logged), so on a
 * fleet larger than that the sums are a lower bound and the maxima can miss a tenant. A failing source skips that sample
 * (counted in `agent_notes_gauge_sample_failures_total`), never throws into the SDK.
 */
export function registerAgentNotesGauges(meter: Meter, sources: AgentNotesGaugeSources): void {
  const pending = meter.createObservableGauge("agent_notes_inbox_pending", { description: "Agent-notes rows waiting in the push inbox, summed over tenants." });
  const oldest = meter.createObservableGauge("agent_notes_oldest_pending_age_seconds", { description: "Age in seconds of the oldest waiting agent-notes row across tenants (0 when none).", unit: "s" });
  const count = meter.createObservableGauge("agent_notes_note_count", { description: "Indexed agent notes summed over tenants, by visibility." });
  const expiredPending = meter.createObservableGauge("agent_notes_expired_pending_count", { description: `Agent notes past their expiry and not yet deleted (erasure lag), summed over tenants; each tenant is capped at ${EXPIRED_BACKLOG_CAP}.` });
  const expiredOldest = meter.createObservableGauge("agent_notes_oldest_expired_age_seconds", { description: "Seconds past expiry of the oldest expired agent note still present across tenants (0 when none).", unit: "s" });

  // One batch callback so both inbox gauges come from a single cross-tenant sample.
  meter.addBatchObservableCallback(
    async (result) => {
      try {
        const sampled = capTenants(await sources.sampleInbox(), "inbox");
        result.observe(pending, sampled.reduce((n, s) => n + s.pending, 0));
        result.observe(oldest, sampled.reduce((m, s) => Math.max(m, s.oldestAgeSeconds), 0));
      } catch {
        // a failed sample leaves the series absent for this scrape
        sources.onSampleFailed?.("inbox");
      }
    },
    [pending, oldest],
  );
  meter.addBatchObservableCallback(
    async (result) => {
      let tenants: string[];
      try {
        tenants = capTenants(await sources.listTenantIds(), "tenants");
      } catch {
        sources.onSampleFailed?.("note_count");
        sources.onSampleFailed?.("expired_backlog");
        return;
      }
      const notes = { org: 0, private: 0 };
      let expiredCount = 0;
      let expiredAge = 0;
      let notesOk = false;
      let expiredOk = false;
      for (const tenantId of tenants) {
        try {
          const counts = await sources.noteCount(tenantId);
          notes.org += counts.org;
          notes.private += counts.private;
          notesOk = true;
        } catch {
          sources.onSampleFailed?.("note_count");
        }
        try {
          const b = await sources.expiredBacklog(tenantId);
          expiredCount += b.count;
          expiredAge = Math.max(expiredAge, b.oldestAgeSeconds);
          expiredOk = true;
        } catch {
          sources.onSampleFailed?.("expired_backlog");
        }
      }
      // Absent (not 0) when no tenant could be read, so a failed sample never looks like an empty backlog.
      if (notesOk) {
        result.observe(count, notes.org, { visibility: "org" });
        result.observe(count, notes.private, { visibility: "private" });
      }
      if (expiredOk) {
        result.observe(expiredPending, expiredCount);
        result.observe(expiredOldest, expiredAge);
      }
    },
    [count, expiredPending, expiredOldest],
  );
}

function capTenants<T>(items: T[], gauge: string): T[] {
  if (items.length <= MAX_SAMPLED_TENANTS) return items;
  // eslint-disable-next-line no-console
  console.warn("agent_notes.gauge_tenants_truncated", { gauge, dropped: items.length - MAX_SAMPLED_TENANTS, cap: MAX_SAMPLED_TENANTS });
  return items.slice(0, MAX_SAMPLED_TENANTS);
}

export const BUDGET_JOBS = ["observations"] as const satisfies readonly BudgetJob[];
export const BUDGET_STOP_REASONS = ["period_limit", "run_token_cap", "unpriced_no_cap", "unpriced_limit", "spend_unreadable"] as const satisfies readonly BudgetStopReason[];

export const COSTING_ROUTES = ["get", "put", "spend"] as const satisfies readonly MemoryCostingRoute[];
export const COSTING_OUTCOMES = ["ok", "validation", "forbidden", "unauthenticated", "unavailable"] as const satisfies readonly MemoryCostingOutcome[];
export const COSTING_STORE_OPS = ["get", "set", "resolve"] as const;
export type CostingStoreOp = (typeof COSTING_STORE_OPS)[number];

export interface MemoryCostingInstruments extends BudgetMetrics, MemoryCostingHttpMetrics {
  /** `memory_settings_changed_total{field}`: one per changed field of the costing settings. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  settingsChanged(field: string): void;
  /** `memory_costing_updates_total`: one per successful settings update (the real change count). */
  updated(): void;
  /** `memory_spend_readout_unpriced_total`: a spend readout was a lower bound because a row has no price. */
  spendReadoutUnpriced(): void;
  /** `memory_costing_store_errors_total{op}` and `memory_costing_store_duration_seconds{op}`. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  storeCall(op: CostingStoreOp, seconds: number, failed: boolean): void;
}

/** Budget and settings counters for the observations job (spec-shared-memory.md P4-D10). Closed enums, no tenant label, seeded at 0. */
export function createMemoryCostingInstruments(meter: Meter): MemoryCostingInstruments {
  const budgetStop = meter.createCounter("memory_budget_stop_total", { description: "A background memory job's budget guard refused the next model call, by job and reason (period_limit is the spend limit being reached)." });
  const changed = meter.createCounter("memory_settings_changed_total", { description: "Memory costing settings changed by an admin, by field (one per field edited, not per request)." });
  const updates = meter.createCounter("memory_costing_updates_total", { description: "Memory costing settings updates that succeeded (one per request)." });
  const alerts = meter.createCounter("memory_budget_alert_total", { description: "A tenant crossed its budget alert threshold, by job. At most once per process per tenant and period window (in-memory dedupe): a restart can alert again." });
  const checks = meter.createCounter("memory_budget_checks_total", { description: "Budget guard checks before a model call, by job and decision (ok, stop): the denominator of the stop counters." });
  const unpricedOk = meter.createCounter("memory_budget_unpriced_ok_total", { description: "Model calls admitted on the token cap alone because the period had an unpriced row (no money limit enforced), by job." });
  const checkDuration = meter.createHistogram("memory_budget_check_duration_seconds", {
    description: "Seconds the budget guard spent reading the ledger before a model call, by job.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.001, 0.005, 0.025, 0.1, 0.5, 2, 10] },
  });
  const requests = meter.createCounter("memory_costing_requests_total", { description: "Memory costing admin route responses, by route (get, put, spend) and outcome." });
  const unpricedReadout = meter.createCounter("memory_spend_readout_unpriced_total", { description: "Spend readouts shown as a lower bound because an observations row has no price." });
  const storeErrors = meter.createCounter("memory_costing_store_errors_total", { description: "Memory costing settings store calls that failed, by op (get, set, resolve)." });
  const storeDuration = meter.createHistogram("memory_costing_store_duration_seconds", {
    description: "Seconds per memory costing settings store call, by op.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.001, 0.005, 0.025, 0.1, 0.5, 2] },
  });
  for (const job of BUDGET_JOBS) {
    alerts.add(0, { job });
    unpricedOk.add(0, { job });
    for (const decision of ["ok", "stop"] as const) checks.add(0, { job, decision });
  }
  for (const job of BUDGET_JOBS) for (const reason of BUDGET_STOP_REASONS) budgetStop.add(0, { job, reason });
  for (const field of MEMORY_COSTING_FIELDS) changed.add(0, { field });
  for (const route of COSTING_ROUTES) for (const outcome of COSTING_OUTCOMES) requests.add(0, { route, outcome });
  for (const op of COSTING_STORE_OPS) storeErrors.add(0, { op });
  updates.add(0);
  unpricedReadout.add(0);
  return {
    budgetStop: (job, reason) => budgetStop.add(1, { job, reason }),
    budgetAlert: (job) => alerts.add(1, { job }),
    budgetCheck: (job, decision) => checks.add(1, { job, decision }),
    budgetUnpricedOk: (job) => unpricedOk.add(1, { job }),
    budgetCheckDuration: (job, seconds) => checkDuration.record(seconds, { job }),
    settingsChanged: (field) => changed.add(1, { field }),
    updated: () => updates.add(1),
    request: (route, outcome) => requests.add(1, { route, outcome }),
    spendReadoutUnpriced: () => unpricedReadout.add(1),
    storeCall: (op, seconds, failed) => {
      storeDuration.record(seconds, { op });
      if (failed) storeErrors.add(1, { op });
    },
  };
}

// Observations job (plan-agent-memory.md Phase 5, P5-7). Closed enums, no tenant, owner or note label; every series seeded at 0.
type ObservationRunLabel = "ok" | "stopped_budget" | "error" | "skipped_disabled" | "skipped_interval";
const OBSERVATION_RUN_LABELS: readonly ObservationRunLabel[] = ["ok", "stopped_budget", "error", "skipped_disabled", "skipped_interval"];
function observationRunLabel(outcome: ObservationRunOutcome): ObservationRunLabel {
  switch (outcome) {
    case "completed":
      return "ok";
    case "budget_stopped":
      return "stopped_budget";
    default:
      return outcome;
  }
}
export const OBSERVATION_CALL_SITE_LABELS = ["observations_grouping", "observations_belief"] as const satisfies readonly ObservationCallSite[];
export const OBSERVATION_GROUP_RESULTS = ["skipped_unchanged", "written", "deleted", "rejected", "refused_visibility", "discarded", "truncated"] as const satisfies readonly ObservationGroupResult[];
export const OBSERVATION_DROP_REASONS = ["forgotten", "disputed", "expired", "owner_gone", "visibility_changed"] as const satisfies readonly ObservationDropReason[];
export const OBSERVATION_REJECT_REASONS = ["schema", "secret", "injection", "size", "evidence"] as const satisfies readonly ObservationRejectReason[];
export const OBSERVATION_STAGES = ["settings", "corpus", "beliefs_list", "grouping", "upsert", "delete", "recorder"] as const satisfies readonly ObservationStage[];
export const OBSERVATION_DURATION_OUTCOMES = ["ok", "stopped_budget", "error"] as const;
export const OBSERVATION_TICK_OUTCOMES = ["ok", "skipped_overlap", "list_failed"] as const;
export const OBSERVATION_TICK_ERROR_WHERES = ["list", "tenant"] as const;

export interface ObservationInstruments extends ObservationMetrics, ObservationsTickMetrics {
  /** `memory_observations_llm_calls_total{call_site,outcome,tier}`, the call duration, and (on ok) the estimated tokens by call site. */
  llmCall(callSite: ObservationCallSite, outcome: "ok" | "error", tier: ModelTier, seconds: number, tokens: number): void;
  /** `memory_observations_last_success_timestamp_seconds`: the last run that completed (not skipped, errored or budget-stopped). */
  observationsLastSuccess(epochSeconds: number): void;
  /** The per-run token histogram (the run's cost in tokens; money lives in the usage ledger). Notes read are the `memory_observations_corpus_notes` histogram. */
  runFinished(tokens: number): void;
}

interface ObservationCounters {
  runs: OtelCounter;
  callTokens: OtelCounter;
  calls: OtelCounter;
  stageErrors: OtelCounter;
  groups: OtelCounter;
  dropped: OtelCounter;
  rejected: OtelCounter;
  ticks: OtelCounter;
  tickErrors: OtelCounter;
}

function seedObservationCounters({ runs, callTokens, calls, stageErrors, groups, dropped, rejected, ticks, tickErrors }: ObservationCounters): void {
  for (const outcome of OBSERVATION_RUN_LABELS) runs.add(0, { outcome });
  for (const call_site of OBSERVATION_CALL_SITE_LABELS) {
    callTokens.add(0, { call_site });
    for (const outcome of ["ok", "error"]) for (const tier of MODEL_TIERS) calls.add(0, { call_site, outcome, tier });
  }
  for (const stage of OBSERVATION_STAGES) stageErrors.add(0, { stage });
  for (const result of OBSERVATION_GROUP_RESULTS) groups.add(0, { result });
  for (const reason of OBSERVATION_DROP_REASONS) dropped.add(0, { reason });
  for (const reason of OBSERVATION_REJECT_REASONS) rejected.add(0, { reason });
  for (const outcome of OBSERVATION_TICK_OUTCOMES) ticks.add(0, { outcome });
  for (const where of OBSERVATION_TICK_ERROR_WHERES) tickErrors.add(0, { where });
}

export function createObservationInstruments(meter: Meter): ObservationInstruments {
  const runs = meter.createCounter("memory_observations_runs_total", { description: "Observations job per-tenant runs, by outcome (ok, stopped_budget, error, skipped_disabled, skipped_interval)." });
  const duration = meter.createHistogram("memory_observations_run_duration_seconds", { description: "Seconds per observations job run that did work, by outcome (ok, stopped_budget, error); skipped runs are not recorded.", unit: "s", advice: { explicitBucketBoundaries: [0.1, 1, 5, 30, 120, 600, 1800] } });
  const callDuration = meter.createHistogram("memory_observations_llm_call_duration_seconds", { description: "Seconds per observations model call, by call site and outcome (ok, error).", unit: "s", advice: { explicitBucketBoundaries: [0.5, 1, 2.5, 5, 10, 30, 60, 120] } });
  const callTokens = meter.createCounter("memory_observations_tokens_total", { description: "Estimated tokens (about 4 characters each) of successful observations model calls, by call site. The usage ledger holds the actuals.", unit: "{token}" });
  const corpusNotes = meter.createHistogram("memory_observations_corpus_notes", { description: "Notes in the corpus a run read; a tenant outgrowing the single-pass design shows here.", advice: { explicitBucketBoundaries: [10, 50, 200, 1000, 5000, 20000] } });
  const stageErrors = meter.createCounter("memory_observations_stage_errors_total", { description: "Run failures by stage (settings, corpus, beliefs_list, grouping, upsert, delete, recorder). A recorder failure means the min-interval throttle did not advance." });
  const tickDuration = meter.createHistogram("memory_observations_tick_duration_seconds", { description: "Seconds per observations scheduler tick (compare with the tick interval to see headroom before skipped_overlap).", unit: "s", advice: { explicitBucketBoundaries: [0.1, 1, 5, 30, 120, 600, 1800] } });
  const tickTenants = meter.createHistogram("memory_observations_tenants_per_tick", { description: "Tenants walked per observations scheduler tick.", advice: { explicitBucketBoundaries: [1, 5, 20, 100, 500] } });
  const calls = meter.createCounter("memory_observations_llm_calls_total", { description: "Observations model calls, by call site, outcome (ok, error) and model tier." });
  const groups = meter.createCounter("memory_observations_groups_total", { description: "Observations belief groups, by result (skipped_unchanged, written, deleted, rejected; refused_visibility is a model breaking the visibility partition and should stay 0; discarded is a cluster under two refs; truncated is a cluster cut by clusterSizeCap)." });
  const dropped = meter.createCounter("memory_observations_evidence_dropped_total", { description: "Evidence notes dropped from a belief, by reason (forgotten, disputed, expired, owner_gone, visibility_changed). Unit: one (belief, note) pair, counted once when the belief is removed." });
  const rejected = meter.createCounter("memory_observations_rejected_total", { description: "Model replies rejected by the belief output validator, by reason." });
  const tokens = meter.createHistogram("memory_observations_run_tokens", { description: "Estimated tokens spent per observations run that made model calls.", advice: { explicitBucketBoundaries: [1000, 5000, 20000, 100000, 500000, 2000000] } });
  const ticks = meter.createCounter("memory_observations_ticks_total", { description: "Observations scheduler ticks, by outcome (ok, skipped_overlap, list_failed)." });
  const tickErrors = meter.createCounter("memory_observations_tick_errors_total", { description: "Observations scheduler errors, by where (list, tenant)." });
  const observationsLastSuccess = createLastSeenGauge(meter, "memory_observations_last_success_timestamp_seconds", "Unix time of the last observations run that completed; absent until the first one in this process (a restart clears it), so alert on a stale value, not on 0.");
  const observationsLastTick = createLastSeenGauge(meter, "memory_observations_last_tick_timestamp_seconds", "Unix time of the last finished observations scheduler tick; absent until the first one in this process.");
  seedObservationCounters({ runs, callTokens, calls, stageErrors, groups, dropped, rejected, ticks, tickErrors });
  return {
    run: (outcome) => runs.add(1, { outcome: observationRunLabel(outcome) }),
    duration: (seconds, outcome) => duration.record(seconds, { outcome: observationRunLabel(outcome) }),
    corpusSize: (n) => corpusNotes.record(n),
    stageError: (stage) => stageErrors.add(1, { stage }),
    group: (result) => groups.add(1, { result }),
    evidenceDropped: (reason, count) => dropped.add(count, { reason }),
    rejected: (reason) => rejected.add(1, { reason }),
    llmCall: (call_site, outcome, tier, seconds, tokens) => {
      calls.add(1, { call_site, outcome, tier });
      callDuration.record(seconds, { call_site, outcome });
      if (outcome === "ok") callTokens.add(tokens, { call_site });
    },
    observationsLastSuccess,
    observationsTickShape: (seconds, tenants) => {
      tickDuration.record(seconds);
      tickTenants.record(tenants);
    },
    runFinished: (t) => {
      if (t > 0) tokens.record(t);
    },
    observationsTick: (outcome) => ticks.add(1, { outcome }),
    observationsTickError: (where) => tickErrors.add(1, { where }),
    observationsLastTick,
  };
}

export type ObservationsSchedulerState = "running" | "idle_listener_off";

/** `memory_observations_scheduler_info{state}` = 1, so a dashboard can tell an idle observations scheduler from a dead one. */
export function observationsSchedulerState(config: { enabled: boolean }): ObservationsSchedulerState {
  return config.enabled ? "running" : "idle_listener_off";
}

export function registerObservationsSchedulerInfo(meter: Meter, state: ObservationsSchedulerState): void {
  meter.createObservableGauge("memory_observations_scheduler_info", { description: "Constant 1; the state label says whether the observations scheduler is running or idle (listener flag off)." }).addCallback((r) => r.observe(1, { state }));
}
