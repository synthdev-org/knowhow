/* eslint-disable @typescript-eslint/no-confusing-void-expression, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// OpenTelemetry instruments behind agent-notes' `NotesMetrics` (spec-agent-notes.md "Observability", R21).
// The module never imports OTel (rule 13); every instrument is created here. Label sets are closed enums,
// no tenant label anywhere: the sampled gauges are fleet aggregates (sum or max over tenants). There is no metric alerting in this repo:
// the gauges, the warn logs and the operator check in docs/ops/hosting.md are the observability.
import type { Counter as OtelCounter, Histogram, Meter } from "@opentelemetry/api";

import { noopNotesMetrics, type ExpiryDeferReason, type ExpiryErrorStage, type ExpirySweepOutcome, type ExpiryTickErrorWhere, type ExpiryTickOutcome, type ForgetAllOutcome, type ForgetAllSource, type GroupReconcileMetrics, type NotesMetrics, type ShareDirection, type TtlFallbackReason, type TtlSource } from "@knowhow/agent-notes";
import { createLastSeenGauge } from "./observation-metrics.js";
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
  const captureAccepted = counter("agent_notes_capture_accepted_total", "Accepted notes under the capture/ key prefix (capture proposals the member accepted). No labels; proposals and rejects are never counted (plan-memory-auto-capture D6).");
  const captureSettingFailures = counter("agent_notes_capture_setting_failures_total", "Capture-prefix writes refused because the tenant capture setting could not be read (fail closed). No labels; a rise means a settings-store fault, not an admin turning capture off.");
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
  return { accepted, forgotten, rejected, rateLimited, limitReached, inboxBacklog, secretRejected, captureAccepted, captureSettingFailures, pushError, memoryShare, disputes, anchored, purged, purgeFailed, sampleFailed, expired, expirySweep, forgetAll, forgetAllPendingDropped, forgetAllRequested, ttlApplied, ttlFallback, expiryTicks, expiryTickErrors, expiryDeferred, expiryErrors, expiryDuration, capped };
}

type NotesInstruments = ReturnType<typeof createNotesInstruments>;

function seedNotesInstruments(c: NotesInstruments): void {
  const { accepted, forgotten, rateLimited, pushError, captureAccepted, memoryShare, expired, expirySweep, forgetAll, ttlApplied, ttlFallback, expiryTicks, expiryTickErrors, expiryDeferred, expiryErrors } = c;
  // Seeded so "absent" differs from "zero"; `unknown` is a forget of a note not (yet) indexed (documented in spec-shared-memory.md finding 11).
  const seeds: readonly (readonly [OtelCounter, string, readonly string[]])[] = [
    [accepted, "visibility", VISIBILITIES],
    [forgotten, "visibility", [...VISIBILITIES, "unknown"]],
    [expired, "visibility", VISIBILITIES],
    [expirySweep, "outcome", EXPIRY_SWEEP_OUTCOMES],
    [pushError, "source", ["request", "sweep"]],
    [rateLimited, "scope", ["credential", "member", "tenant", "ip"]],
    [ttlApplied, "source", TTL_SOURCES],
    [ttlFallback, "reason", TTL_FALLBACK_REASONS],
    [expiryTicks, "outcome", EXPIRY_TICK_OUTCOMES],
    [expiryTickErrors, "where", EXPIRY_TICK_ERROR_WHERES],
    [expiryDeferred, "reason", EXPIRY_DEFER_REASONS],
    [expiryErrors, "stage", EXPIRY_ERROR_STAGES],
  ];
  for (const [counter, label, values] of seeds) for (const value of values) counter.add(0, { [label]: value });
  captureAccepted.add(0);
  c.captureSettingFailures.add(0);
  for (const outcome of FORGET_ALL_OUTCOMES) for (const source of FORGET_ALL_SOURCES) forgetAll.add(0, { outcome, source });
  for (const direction of SHARE_DIRECTIONS) for (const outcome of SHARE_OUTCOMES) memoryShare.add(0, { direction, outcome });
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

function lifecycleMetrics(c: NotesInstruments, expiryLastTick: NotesMetrics["expiryLastTick"]): Partial<NotesMetrics> {
  const { forgetAll, forgetAllPendingDropped, forgetAllRequested, ttlApplied, ttlFallback, expiryTicks, expiryTickErrors, expiryDeferred, expiryErrors, expirySweep, expiryDuration, expired } = c;
  return {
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
  };
}

export function createAgentNotesTelemetry(meter: Meter): AgentNotesTelemetry {
  const c = createNotesInstruments(meter);
  seedNotesInstruments(c);
  const { accepted, forgotten, rejected, rateLimited, limitReached, inboxBacklog, secretRejected, captureAccepted, captureSettingFailures, pushError, memoryShare, disputes, anchored, purged, purgeFailed, sampleFailed, capped } = c;
  const expiryLastTick = createLastSeenGauge(meter, "agent_notes_expiry_last_tick_timestamp_seconds", "Unix time the expiry scheduler last finished a tick (absent until the first); a stale value means a wedged scheduler.");
  const recent = createRecentTenants();
  return {
    metrics: {
      ...noopNotesMetrics,
      ...lifecycleMetrics(c, expiryLastTick),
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
      // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
      captureAccepted: () => captureAccepted.add(1),
      captureSettingFailed: () => captureSettingFailures.add(1),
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

export const GROUP_RECONCILE_OUTCOMES = ["ok", "partial", "error"] as const;

/**
 * The orphaned-group-note hygiene job's instruments (plan-memory-groups.md G3): `agent_notes_group_reconcile_total{outcome}` (one per tenant run),
 * `agent_notes_group_reconcile_ticks_total{outcome}` (one per scheduler tick) and `memory_group_notes_reverted_total` (notes rewritten to private).
 * Closed enums, seeded at 0; never a tenant, member, group id or name label.
 */
export function createGroupReconcileInstruments(meter: Meter): GroupReconcileMetrics {
  const runs = meter.createCounter("agent_notes_group_reconcile_total", { description: "Orphaned-group-note hygiene runs (one per tenant), by outcome (ok, partial, error)." });
  const ticks = meter.createCounter("agent_notes_group_reconcile_ticks_total", { description: "Group-reconcile scheduler ticks, by outcome (ok, list_failed, skipped_overlap)." });
  const reverted = meter.createCounter("memory_group_notes_reverted_total", { description: "Group notes rewritten to private because their group was deleted (a count of notes, never per group)." });
  const lastTick = createLastSeenGauge(meter, "agent_notes_group_reconcile_last_tick_timestamp_seconds", "Unix time the group-reconcile scheduler last finished a tick (absent until the first in this process); a stale value means a wedged scheduler.");
  const pendingByTenant = new Map<string, number>(); // keyed in memory only; the gauge exports the sum, never the tenant
  meter.createObservableGauge("agent_notes_group_orphans_pending", { description: "Orphaned group notes seen by each tenant's latest reconcile run and not yet reverted to private, summed over tenants (a lower bound while a pass is partial)." }).addCallback((r) => {
    let total = 0;
    for (const n of pendingByTenant.values()) total += n;
    r.observe(total);
  });
  for (const outcome of GROUP_RECONCILE_OUTCOMES) runs.add(0, { outcome });
  for (const outcome of EXPIRY_TICK_OUTCOMES) ticks.add(0, { outcome });
  reverted.add(0);
  return { run: (outcome) => { runs.add(1, { outcome }); }, reverted: (count) => { reverted.add(count); }, tick: (outcome) => { ticks.add(1, { outcome }); }, lastTick, orphansPending: (tenantId, count) => { pendingByTenant.set(tenantId, count); } };
}

export const GROUP_OPS = ["create", "rename", "delete", "member_add", "member_remove"] as const;
export const GROUP_SOURCES = ["local", "directory"] as const;
export const GROUP_HTTP_ROUTES = ["list", "mine", "create", "rename", "delete", "members", "member_add", "member_remove"] as const;
export const GROUP_HTTP_OUTCOMES = ["ok", "validation", "forbidden", "not_found", "conflict", "unauthenticated", "unavailable"] as const;

/**
 * Group management instruments (plan-memory-groups.md "Observability"): `accounts_group_changes_total{op,source}` and
 * `accounts_group_requests_total{route,outcome}`. Closed enums, seeded at 0; never a tenant, member, group id or name label.
 */
export function createGroupInstruments(meter: Meter): { changed(op: (typeof GROUP_OPS)[number], source: (typeof GROUP_SOURCES)[number]): void; request(route: (typeof GROUP_HTTP_ROUTES)[number], outcome: (typeof GROUP_HTTP_OUTCOMES)[number]): void } {
  const changes = meter.createCounter("accounts_group_changes_total", { description: "Group management changes by operation and source (local, directory)." });
  const requests = meter.createCounter("accounts_group_requests_total", { description: "Group management HTTP requests by route and outcome." });
  for (const op of GROUP_OPS) for (const source of GROUP_SOURCES) changes.add(0, { op, source });
  for (const route of GROUP_HTTP_ROUTES) for (const outcome of GROUP_HTTP_OUTCOMES) requests.add(0, { route, outcome });
  return { changed: (op, source) => { changes.add(1, { op, source }); }, request: (route, outcome) => { requests.add(1, { route, outcome }); } };
}

export const DIRECTORY_SYNC_METRIC_OUTCOMES = ["synced", "unavailable", "timeout", "malformed", "error", "skipped_inactive"] as const;

/**
 * Directory seam (plan-memory-groups.md G5): `accounts_group_directory_sync_total{outcome}` plus a last-success gauge
 * (`accounts_group_directory_last_success_timestamp_seconds`, 0 until the first synced run; alert when it falls behind the staleness limit).
 * Process-wide by design: a per-tenant stale-member count would need a cross-tenant read, and no label may name a tenant, user or group.
 */
export function createGroupDirectoryInstruments(meter: Meter, now: () => number = Date.now): { outcome(o: (typeof DIRECTORY_SYNC_METRIC_OUTCOMES)[number]): void } {
  const syncs = meter.createCounter("accounts_group_directory_sync_total", { description: "Directory group syncs after SSO sign-in, by outcome." });
  for (const outcome of DIRECTORY_SYNC_METRIC_OUTCOMES) syncs.add(0, { outcome });
  let lastSuccessSeconds = 0;
  meter.createObservableGauge("accounts_group_directory_last_success_timestamp_seconds", { description: "Unix time of the last successful directory sync (0 = none yet)." }).addCallback((r) => { r.observe(lastSuccessSeconds); });
  return { outcome: (o) => { syncs.add(1, { outcome: o }); if (o === "synced") lastSuccessSeconds = Math.floor(now() / 1000); } };
}

const VISIBILITIES = ["org", "private", "group"] as const;
const EXPIRY_SWEEP_OUTCOMES = ["ok", "partial", "error"] as const satisfies readonly ExpirySweepOutcome[];
const FORGET_ALL_SOURCES = ["user", "member_removal"] as const satisfies readonly ForgetAllSource[];
const TTL_SOURCES = ["explicit", "tenant", "default", "none"] as const satisfies readonly TtlSource[];
const TTL_FALLBACK_REASONS = ["error", "out_of_range"] as const satisfies readonly TtlFallbackReason[];
const EXPIRY_TICK_OUTCOMES = ["ok", "list_failed", "skipped_overlap"] as const satisfies readonly ExpiryTickOutcome[];
const EXPIRY_TICK_ERROR_WHERES = ["tenant", "list"] as const satisfies readonly ExpiryTickErrorWhere[];
const EXPIRY_DEFER_REASONS = ["inbox_full", "batch_cap"] as const satisfies readonly ExpiryDeferReason[];
const EXPIRY_ERROR_STAGES = ["catalog", "backlog", "push"] as const satisfies readonly ExpiryErrorStage[];
const FORGET_ALL_OUTCOMES = ["ok", "partial", "denied", "error"] as const satisfies readonly ForgetAllOutcome[];
const SHARE_DIRECTIONS = ["share", "unshare", "share_group", "unshare_group", "retarget_group"] as const satisfies readonly ShareDirection[];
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
/** Closed outcome set of `memory_reflect_calls_total` (plan-memory-reflect.md Phase 3); mirrors search/'s `ReflectCallOutcome` plus `denied` (no member behind the credential) and `invalid` (bad query or not_configured), so the denominator is complete. */
export const REFLECT_OUTCOMES = ["answered", "abstained", "no_results", "denied", "invalid", "rate_limited", "budget_exhausted", "disabled", "error"] as const;
export type ReflectMetricOutcome = (typeof REFLECT_OUTCOMES)[number];

export interface ReflectInstruments {
  onCall(outcome: ReflectMetricOutcome, seconds: number): void;
  onSources(count: number): void;
  /** A denied call has no duration worth recording (it ended at the credential check). */
  onDenied(): void;
  /** A bad query or not_configured call: counted `invalid`, no duration. */
  onInvalid(): void;
  /** `memory_reflect_abstained_total{reason}`: why an abstain happened (closed set). */
  onAbstain(reason: ReflectAbstainReason): void;
}

/** Closed reason set of `memory_reflect_abstained_total`: `synthesis_unavailable` is a model outage, the other two a content gap. */
export const REFLECT_ABSTAIN_REASONS = ["restricted_sources", "insufficient_sources", "synthesis_unavailable"] as const;
export type ReflectAbstainReason = (typeof REFLECT_ABSTAIN_REASONS)[number];

/** `memory_reflect_*`: one closed `outcome` label, no tenant, member, query or note label; every series seeded at 0. */
export function createReflectInstruments(meter: Meter): ReflectInstruments {
  const calls = meter.createCounter("memory_reflect_calls_total", { description: "knowhow_reflect calls by outcome (answered, abstained, no_results, denied, invalid, rate_limited, budget_exhausted, disabled, error)." });
  const duration = meter.createHistogram("memory_reflect_duration_seconds", {
    description: "Seconds per knowhow_reflect call that passed the policy gate (retrieval plus the model call), by outcome.",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.05, 0.25, 0.5, 1, 2, 4, 8, 15] },
  });
  const sources = meter.createHistogram("memory_reflect_sources_used", {
    description: "Notes cited by an answered knowhow_reflect call.",
    advice: { explicitBucketBoundaries: [1, 2, 3, 5, 8, 13, 21] },
  });
  const abstained = meter.createCounter("memory_reflect_abstained_total", { description: "knowhow_reflect abstains by reason (restricted_sources, insufficient_sources, synthesis_unavailable): a model outage reads apart from a content gap." });
  for (const outcome of REFLECT_OUTCOMES) calls.add(0, { outcome });
  for (const reason of REFLECT_ABSTAIN_REASONS) abstained.add(0, { reason });
  return {
    onCall: (outcome, seconds) => {
      calls.add(1, { outcome });
      if (outcome === "answered" || outcome === "abstained" || outcome === "no_results" || outcome === "error") duration.record(seconds, { outcome });
    },
    onSources: (count) => { sources.record(count); },
    onDenied: () => { calls.add(1, { outcome: "denied" }); },
    onInvalid: () => { calls.add(1, { outcome: "invalid" }); },
    onAbstain: (reason) => { abstained.add(1, { reason }); },
  };
}

/** The eight read surfaces of `memory_visibility_reads_total` (spec-shared-memory.md finding 11). */
export const MEMORY_SURFACES = ["search", "fetch", "related", "list", "count", "wiki", "export", "admin"] as const;
// `member` is the `list`/`count` surfaces' member read; search/fetch/related report `member_with_groups` / `member_no_groups` (plan-memory-groups.md G2).
export const MEMORY_VIEWER_KINDS = ["member", "none", "member_with_groups", "member_no_groups"] as const;
export const VIEWER_MISSING_REASONS = ["member_credential_without_member_id", "wire_viewer_rejected", "groups_without_member"] as const;
export const GROUP_LOOKUP_OUTCOMES = ["ok", "empty", "error", "invalid", "timeout"] as const;

/** `memory_group_lookup_duration_seconds`: one per group lookup, no label. */
export function createGroupLookupDuration(meter: Meter): Histogram {
  return meter.createHistogram("memory_group_lookup_duration_seconds", {
    description: "Seconds per member group lookup at the agent-key resolver (the timeout is 0.25 s).",
    unit: "s",
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5] },
  });
}

/** `memory_group_lookup_total{outcome}`: one per authenticated agent-key request that resolved a group set. No tenant, member or group label. */
export function createGroupLookupCounter(meter: Meter): OtelCounter {
  const c = meter.createCounter("memory_group_lookup_total", { description: "Per-request member group lookups at the agent-key resolver, by outcome (ok, empty, error=threw, invalid=malformed or over-cap, timeout)." });
  for (const outcome of GROUP_LOOKUP_OUTCOMES) c.add(0, { outcome });
  return c;
}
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

/** `agent_notes_group_reconcile_scheduler_info{state}` = 1: `running`, or `idle_listener_off` (the reconcile job starts with the listener flag), so a dashboard can tell an idle job from a dead one. */
export function registerGroupReconcileSchedulerInfo(meter: Meter, config: { enabled: boolean }): void {
  const state = config.enabled ? "running" : "idle_listener_off";
  meter.createObservableGauge("agent_notes_group_reconcile_scheduler_info", { description: "Constant 1; the state label says whether the group-reconcile scheduler is running or idle because the listener flag is off." }).addCallback((r) => r.observe(1, { state }));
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
      const notes = { org: 0, private: 0, group: 0 };
      let expiredCount = 0;
      let expiredAge = 0;
      let notesOk = false;
      let expiredOk = false;
      for (const tenantId of tenants) {
        try {
          const counts = await sources.noteCount(tenantId);
          notes.org += counts.org;
          notes.private += counts.private;
          notes.group += counts.group;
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
        result.observe(count, notes.group, { visibility: "group" });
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

export * from "./observation-metrics.js";
