// R21: one assertion per metric - name, label set and increment, read off a recording meter (the repo's fake-Meter
// convention, see projects-runtime-metrics.test.ts).
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";
import { MODEL_TIERS } from "@knowhow/indexing";

import {
  createAgentKeyIssuedCounter,
  createAgentKeyRejectedCounter,
  createAgentKeyResolvedCounter,
  createAgentNotesTelemetry,
  createDeliverLagHistogram,
  createEnrichmentBlockedCounter,
  createMemoryCostingInstruments,
  createObservationInstruments,
  observationsSchedulerState,
  createMemoryToolInstruments,
  createGroupLookupCounter,
  createGroupLookupDuration, registerGroupReconcileSchedulerInfo, createMemoryVisibilityInstruments, createGroupReconcileInstruments,
  createReflectInstruments,
  REFLECT_OUTCOMES,
  MAX_SAMPLED_TENANTS,
  registerAgentNotesConfigInfo,
  registerAgentNotesGauges,
  registerAgentNotesSchedulerInfo,
  schedulerInfoState,
  createDeleteDeliveredInstruments,
  createAccountsMemberCounters,
  createAgentKeyRevokedCounter,
  createPolicyStampErrorHandler,
  createGroupDirectoryInstruments,
  DIRECTORY_SYNC_METRIC_OUTCOMES,
} from "./agent-notes-metrics.js";

type Add = { name: string; value: number; attrs?: Record<string, unknown> };

function recordingMeter() {
  const adds: Add[] = [];
  const created: string[] = [];
  const histograms: { name: string; opts: unknown }[] = [];
  const records: { name: string; value: number; attrs?: unknown }[] = [];
  const gauges = new Map<string, { observe: unknown[][]; callbacks: ((r: unknown) => unknown)[] }>();
  const batches: ((r: unknown) => unknown)[] = [];
  let batchGauges: unknown[] = [];
  const meter = {
    createCounter: (name: string) => {
      created.push(name);
      return { add: (value: number, attrs?: Record<string, unknown>) => adds.push({ name, value, ...(attrs && { attrs }) }) };
    },
    createHistogram: (name: string, opts: unknown) => {
      created.push(name);
      histograms.push({ name, opts });
      return { record: (value: number, attrs?: unknown) => records.push({ name, value, attrs }) };
    },
    createObservableGauge: (name: string) => {
      const g = { name, addCallback: (cb: (r: unknown) => unknown) => gauges.get(name)!.callbacks.push(cb) };
      gauges.set(name, { observe: [], callbacks: [] });
      return g;
    },
    addBatchObservableCallback: (cb: (r: unknown) => unknown, g: unknown[]) => {
      batches.push(cb);
      batchGauges = g;
    },
  } as unknown as Meter;
  const observations: { gauge: string; value: number; attrs: unknown }[] = [];
  const result = { observe: (g: { name: string } | number, v: unknown, a?: unknown) => (typeof g === "number" ? observations.push({ gauge: "?", value: g, attrs: v }) : observations.push({ gauge: g.name, value: v as number, attrs: a })) };
  return { meter, histograms, records, adds, created, gauges, observations, result, runBatch: async () => { for (const b of batches) await b(result); }, batchGauges: () => batchGauges };
}

describe("agent-notes counters", () => {
  const cases: [string, (m: ReturnType<typeof createAgentNotesTelemetry>["metrics"]) => void, Add][] = [
    ["agent_notes_accepted_total", (m) => m.accepted("private"), { name: "agent_notes_accepted_total", value: 1, attrs: { visibility: "private" } }],
    ["agent_notes_forgotten_total", (m) => m.forgotten("unknown"), { name: "agent_notes_forgotten_total", value: 1, attrs: { visibility: "unknown" } }],
    ["agent_notes_rejected_total{reason}", (m) => m.rejected("possible_secret"), { name: "agent_notes_rejected_total", value: 1, attrs: { reason: "possible_secret" } }],
    ["agent_notes_rate_limited_total{scope=ip}", (m) => m.rateLimited("ip"), { name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "ip" } }],
    ["agent_notes_rate_limited_total{scope=credential}", (m) => m.rateLimited("credential"), { name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "credential" } }],
    ["agent_notes_rate_limited_total{scope=tenant}", (m) => m.rateLimited("tenant"), { name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "tenant" } }],
    ["agent_notes_limit_reached_total{scope=tenant}", (m) => m.limitReached("tenant"), { name: "agent_notes_limit_reached_total", value: 1, attrs: { scope: "tenant" } }],
    ["agent_notes_limit_reached_total{scope=author}", (m) => m.limitReached("author"), { name: "agent_notes_limit_reached_total", value: 1, attrs: { scope: "author" } }],
    ["agent_notes_inbox_backlog_total", (m) => m.inboxBacklog(), { name: "agent_notes_inbox_backlog_total", value: 1 }],
    ["agent_notes_secret_rejected_total", (m) => m.secretRejected(), { name: "agent_notes_secret_rejected_total", value: 1 }],
    ["agent_notes_capture_accepted_total", (m) => m.captureAccepted(), { name: "agent_notes_capture_accepted_total", value: 1 }],
    ["agent_notes_push_error_total{source=request}", (m) => m.pushError(), { name: "agent_notes_push_error_total", value: 1, attrs: { source: "request" } }],
    ["agent_notes_push_error_total{source=sweep}", (m) => m.pushError("sweep"), { name: "agent_notes_push_error_total", value: 1, attrs: { source: "sweep" } }],
    ["agent_notes_capture_setting_failures_total", (m) => m.captureSettingFailed(), { name: "agent_notes_capture_setting_failures_total", value: 1 }],
    ["agent_notes_tenant_ttl_fallback_total{reason}", (m) => m.ttlFallback("out_of_range"), { name: "agent_notes_tenant_ttl_fallback_total", value: 1, attrs: { reason: "out_of_range" } }],
    ["agent_notes_ttl_applied_total{source}", (m) => m.ttlApplied("default"), { name: "agent_notes_ttl_applied_total", value: 1, attrs: { source: "default" } }],
    ["agent_notes_expiry_ticks_total{outcome}", (m) => m.expiryTick("skipped_overlap"), { name: "agent_notes_expiry_ticks_total", value: 1, attrs: { outcome: "skipped_overlap" } }],
    ["agent_notes_expiry_tick_errors_total{where}", (m) => m.expiryTickError("list"), { name: "agent_notes_expiry_tick_errors_total", value: 1, attrs: { where: "list" } }],
    ["agent_notes_expiry_deferred_total{reason}", (m) => m.expiryDeferred("inbox_full"), { name: "agent_notes_expiry_deferred_total", value: 1, attrs: { reason: "inbox_full" } }],
    ["agent_notes_expiry_errors_total{stage}", (m) => m.expiryError("backlog"), { name: "agent_notes_expiry_errors_total", value: 1, attrs: { stage: "backlog" } }],
    ["agent_notes_forget_all_pending_dropped_total", (m) => m.forgetAllPendingDropped(3), { name: "agent_notes_forget_all_pending_dropped_total", value: 3 }],
    ["agent_notes_disputes_total", (m) => m.disputesWritten(), { name: "agent_notes_disputes_total", value: 1 }],
    ["agent_notes_anchored_total", (m) => m.anchoredWritten(), { name: "agent_notes_anchored_total", value: 1 }],
  ];
  it.each(cases)("%s", (_label, emit, expected) => {
    const r = recordingMeter();
    emit(createAgentNotesTelemetry(r.meter).metrics);
    expect(r.adds.filter((a) => a.value > 0)).toEqual([expected]);
  });

  it("accepted and forgotten are zero-initialised over their closed visibility enums", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter);
    const zeros = (name: string) => r.adds.filter((a) => a.name === name && a.value === 0).map((a) => (a.attrs as { visibility: string }).visibility).sort();
    expect(zeros("agent_notes_accepted_total")).toEqual(["group", "org", "private"]);
    expect(zeros("agent_notes_forgotten_total")).toEqual(["group", "org", "private", "unknown"]);
  });

  it.each([
    ["share", "applied"],
    ["share", "noop"],
    ["unshare", "not_found"],
    ["unshare", "refused"],
    ["share", "pending"],
    ["share", "unavailable"],
  ] as const)("memory_share_total{direction,outcome}: %s %s keeps the outcome distinct (refused is not unavailable)", (direction, outcome) => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter).metrics.shared(direction, outcome);
    expect(r.adds.filter((a) => a.name === "memory_share_total" && a.value > 0)).toEqual([{ name: "memory_share_total", value: 1, attrs: { direction, outcome } }]);
    expect(r.created).not.toContain("agent_notes_share_transitions_total");
  });

  it("memory_share_total is zero-initialised over direction x outcome (30 series, five directions)", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter);
    const zeros = r.adds.filter((a) => a.name === "memory_share_total" && a.value === 0).map((a) => `${(a.attrs as { direction: string }).direction}/${(a.attrs as { outcome: string }).outcome}`);
    expect(zeros).toHaveLength(30);
    for (const d of ["share_group", "unshare_group", "retarget_group"]) expect(zeros).toContain(`${d}/applied`);
    expect(zeros).toContain("unshare/refused");
    expect(zeros).toContain("share/unavailable");
  });

  it("expiry and forget-all instruments increment with their closed label values", () => {
    const r = recordingMeter();
    const m = createAgentNotesTelemetry(r.meter).metrics;
    m.expired("private");
    m.expirySweepRun("partial");
    m.forgetAll("denied", "member_removal");
    m.expirySweepDuration(1.5);
    m.forgetAllRequested(42);
    expect(r.adds.filter((a) => a.value > 0)).toEqual([
      { name: "agent_notes_expired_total", value: 1, attrs: { visibility: "private" } },
      { name: "agent_notes_expiry_sweep_total", value: 1, attrs: { outcome: "partial" } },
      { name: "agent_notes_forget_all_total", value: 1, attrs: { outcome: "denied", source: "member_removal" } },
    ]);
    expect(r.records).toEqual([
      { name: "agent_notes_expiry_sweep_duration_seconds", value: 1.5, attrs: undefined },
      { name: "agent_notes_forget_all_notes_requested", value: 42, attrs: undefined },
    ]);
  });

  it("expiry and forget-all counters are zero-seeded over their closed enums", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter);
    const zeros = (name: string, key: string) => r.adds.filter((a) => a.name === name && a.value === 0).map((a) => (a.attrs as Record<string, string>)[key]).sort();
    expect(zeros("agent_notes_expired_total", "visibility")).toEqual(["group", "org", "private"]);
    expect(zeros("agent_notes_expiry_sweep_total", "outcome")).toEqual(["error", "ok", "partial"]);
    expect(zeros("agent_notes_forget_all_total", "outcome")).toEqual(["denied", "denied", "error", "error", "ok", "ok", "partial", "partial"]);
    expect(zeros("agent_notes_forget_all_total", "source")).toEqual(["member_removal", "member_removal", "member_removal", "member_removal", "user", "user", "user", "user"]);
    expect(zeros("agent_notes_expiry_ticks_total", "outcome")).toEqual(["list_failed", "ok", "skipped_overlap"]);
    expect(zeros("agent_notes_expiry_tick_errors_total", "where")).toEqual(["list", "tenant"]);
    expect(zeros("agent_notes_expiry_deferred_total", "reason")).toEqual(["batch_cap", "inbox_full"]);
    expect(zeros("agent_notes_expiry_errors_total", "stage")).toEqual(["backlog", "catalog", "push"]);
    expect(zeros("agent_notes_tenant_ttl_fallback_total", "reason")).toEqual(["error", "out_of_range"]);
    expect(zeros("agent_notes_ttl_applied_total", "source")).toEqual(["default", "explicit", "none", "tenant"]);
    expect(zeros("agent_notes_push_error_total", "source")).toEqual(["request", "sweep"]);
    expect(r.histograms.map((h) => h.name)).toContain("agent_notes_expiry_sweep_duration_seconds");
  });

  it("a label outside the closed enum is rejected at compile time", () => {
    const m = createAgentNotesTelemetry(recordingMeter().meter).metrics;
    // @ts-expect-error not a ForgetAllOutcome
    m.forgetAll("bogus", "user");
    // @ts-expect-error not an ExpirySweepOutcome
    m.expirySweepRun("denied");
    // @ts-expect-error not a visibility
    m.expired("unknown");
  });

  it("push_inbox_parked_purged_total{source} adds the purged count", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter).parkedPurged("agent-notes", 4);
    expect(r.adds.filter((a) => a.value > 0)).toEqual([{ name: "push_inbox_parked_purged_total", value: 4, attrs: { source: "agent-notes" } }]);
  });

  it("push_inbox_parked_purge_failures_total{source} and agent_notes_gauge_sample_failures_total{gauge} increment", () => {
    const r = recordingMeter();
    const t = createAgentNotesTelemetry(r.meter);
    t.parkedPurgeFailed("agent-notes");
    t.gaugeSampleFailed("inbox");
    expect(r.adds.filter((a) => a.value > 0)).toEqual([
      { name: "push_inbox_parked_purge_failures_total", value: 1, attrs: { source: "agent-notes" } },
      { name: "agent_notes_gauge_sample_failures_total", value: 1, attrs: { gauge: "inbox" } },
    ]);
  });

  it("the tick-capped debug counter increments", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter).tickCapped();
    expect(r.adds.filter((a) => a.value > 0)).toEqual([{ name: "agent_notes_drain_tick_capped_total", value: 1 }]);
  });

  it("agent_key_rejected_total{reason} is the counter identity's resolver adds to", () => {
    const r = recordingMeter();
    createAgentKeyRejectedCounter(r.meter).add(1, { reason: "expired" });
    expect(r.adds.filter((a) => a.value > 0)).toEqual([{ name: "agent_key_rejected_total", value: 1, attrs: { reason: "expired" } }]);
    expect(r.adds.filter((a) => a.value === 0).map((a) => a.attrs)).toEqual([{ reason: "expired" }, { reason: "revoked" }, { reason: "unknown" }]);
  });

  it("agent_key_issued_total and agent_key_resolved_total seed memory_write true and false at 0", () => {
    const r = recordingMeter();
    createAgentKeyIssuedCounter(r.meter);
    createAgentKeyResolvedCounter(r.meter);
    expect(r.adds.map((a) => [a.name, a.value, a.attrs])).toEqual([
      ["agent_key_issued_total", 0, { memory_write: "true" }],
      ["agent_key_issued_total", 0, { memory_write: "false" }],
      ["agent_key_resolved_total", 0, { memory_write: "true" }],
      ["agent_key_resolved_total", 0, { memory_write: "false" }],
    ]);
  });

  it("every counter name is in the agent_notes_* namespace or is a named cross-module metric", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter);
    for (const n of r.created) expect(n).toMatch(/^(agent_notes_[a-z_]+_total|agent_notes_expiry_sweep_duration_seconds|agent_notes_forget_all_notes_requested|memory_share_total|push_inbox_parked_purge(d|_failures)_total)$/);
    const cross = recordingMeter();
    createMemoryVisibilityInstruments(cross.meter);
    createEnrichmentBlockedCounter(cross.meter);
    createDeliverLagHistogram(cross.meter);
    expect(cross.created).toEqual(["memory_visibility_reads_total", "memory_viewer_missing_total", "indexing_enrichment_blocked_total", "connectors_push_inbox_deliver_lag_seconds"]);
  });

  it("remembers recent tenants for the note_count gauge, most recent last, bounded", () => {
    const t = createAgentNotesTelemetry(recordingMeter().meter);
    t.metrics.tenantSeen("a");
    t.metrics.tenantSeen("b");
    t.metrics.tenantSeen("a");
    expect(t.recentTenants()).toEqual(["b", "a"]);
    for (let i = 0; i < MAX_SAMPLED_TENANTS + 50; i++) t.metrics.tenantSeen(`t${i}`);
    expect(t.recentTenants()).toHaveLength(MAX_SAMPLED_TENANTS);
    expect(t.recentTenants()).not.toContain("a");
  });
});

describe("phase 1 visibility metrics", () => {
  it("memory_visibility_reads_total and memory_viewer_missing_total are zero-initialised over closed enums", () => {
    const r = recordingMeter();
    createMemoryVisibilityInstruments(r.meter);
    expect(r.adds.every((a) => a.value === 0)).toBe(true);
    const reads = r.adds.filter((a) => a.name === "memory_visibility_reads_total");
    const missing = r.adds.filter((a) => a.name === "memory_viewer_missing_total");
    expect(reads).toHaveLength(32); // 8 surfaces x 4 viewer kinds
    expect(missing).toHaveLength(24); // 8 surfaces x 3 reasons
    expect(new Set(reads.map((a) => a.attrs!.viewer_kind))).toEqual(new Set(["member", "none", "member_with_groups", "member_no_groups"]));
    expect(new Set(missing.map((a) => a.attrs!.reason))).toEqual(new Set(["member_credential_without_member_id", "wire_viewer_rejected", "groups_without_member"]));
    expect(new Set(reads.map((a) => a.attrs!.surface))).toEqual(new Set(["search", "fetch", "related", "list", "count", "wiki", "export", "admin"]));
  });

  it("memory_group_lookup_total seeds its five outcomes at 0 and carries no tenant, member or group label", () => {
    const r = recordingMeter();
    const c = createGroupLookupCounter(r.meter);
    const seeded = r.adds.filter((a) => a.name === "memory_group_lookup_total");
    expect(seeded.map((a) => a.attrs)).toEqual([{ outcome: "ok" }, { outcome: "empty" }, { outcome: "error" }, { outcome: "invalid" }, { outcome: "timeout" }]);
    expect(seeded.every((a) => a.value === 0)).toBe(true);
    c.add(1, { outcome: "ok" });
    expect(r.adds.at(-1)).toMatchObject({ name: "memory_group_lookup_total", value: 1, attrs: { outcome: "ok" } });
  });

  it("memory_group_lookup_duration_seconds is a seconds histogram with a 0.25 s and a 0.5 s bucket and no labels", () => {
    const r = recordingMeter();
    createGroupLookupDuration(r.meter).record(0.01);
    expect(r.histograms[0]).toMatchObject({ name: "memory_group_lookup_duration_seconds", opts: { unit: "s", advice: { explicitBucketBoundaries: expect.arrayContaining([0.25, 0.5]) } } });
    expect(r.records[0]).toMatchObject({ name: "memory_group_lookup_duration_seconds", value: 0.01, attrs: undefined });
  });

  it("no new metric carries a per-member, owner, ref, key or source_id label, and no fetch/related denial counter exists", () => {
    const r = recordingMeter();
    createMemoryVisibilityInstruments(r.meter);
    const bump = createEnrichmentBlockedCounter(r.meter);
    bump("agent-notes");
    for (const a of r.adds) for (const k of Object.keys(a.attrs ?? {})) expect(["member", "owner", "ref", "key", "source_id", "tenant_id"]).not.toContain(k);
    expect(r.created.filter((n) => /denied|denial/.test(n))).toEqual([]);
  });

  it("agent_notes_capture_accepted_total is seeded at 0, takes no labels, and every agent-notes counter label stays out of the forbidden set", () => {
    const r = recordingMeter();
    const t = createAgentNotesTelemetry(r.meter);
    expect(r.adds.filter((x) => x.name === "agent_notes_capture_accepted_total")).toEqual([{ name: "agent_notes_capture_accepted_total", value: 0 }]);
    expect(r.adds.filter((x) => x.name === "agent_notes_capture_setting_failures_total")).toEqual([{ name: "agent_notes_capture_setting_failures_total", value: 0 }]);
    t.metrics.captureAccepted();
    expect(r.adds.filter((x) => x.name === "agent_notes_capture_accepted_total" && x.value > 0)).toEqual([{ name: "agent_notes_capture_accepted_total", value: 1 }]);
    for (const x of r.adds) for (const k of Object.keys(x.attrs ?? {})) expect(["member", "author", "owner", "ref", "key", "source_id", "tenant_id", "title", "body"]).not.toContain(k);
    expect(r.created.filter((n) => /proposal|propose|reject.*capture/.test(n))).toEqual([]);
  });

  it("indexing_enrichment_blocked_total seeds both sources at 0 and counts by source", () => {
    const r = recordingMeter();
    createEnrichmentBlockedCounter(r.meter)("conventions");
    expect(r.adds).toEqual([
      { name: "indexing_enrichment_blocked_total", value: 0, attrs: { source: "agent-notes" } },
      { name: "indexing_enrichment_blocked_total", value: 0, attrs: { source: "agent-beliefs" } },
      { name: "indexing_enrichment_blocked_total", value: 0, attrs: { source: "conventions" } },
      { name: "indexing_enrichment_blocked_total", value: 1, attrs: { source: "conventions" } },
    ]);
  });

  it("connectors_push_inbox_deliver_lag_seconds is a seconds histogram with the 2-minute-promise buckets", () => {
    const r = recordingMeter();
    createDeliverLagHistogram(r.meter);
    expect(r.histograms).toEqual([
      { name: "connectors_push_inbox_deliver_lag_seconds", opts: expect.objectContaining({ unit: "s", advice: { explicitBucketBoundaries: [5, 15, 30, 60, 90, 120, 180, 300, 600] } }) },
    ]);
  });

  it.each([
    [{ rlsBackstop: false }, { rls_backstop: "off", mcp_write_enabled: "off", viewer_mode: "member_id", default_ttl: "none" }],
    [{ rlsBackstop: false }, { rls_backstop: "off", mcp_write_enabled: "off", viewer_mode: "member_id", default_ttl: "none" }],
    [{ rlsBackstop: false, defaultTtlSet: true }, { rls_backstop: "off", mcp_write_enabled: "off", viewer_mode: "member_id", default_ttl: "set" }],
    [{ rlsBackstop: false, mcpWriteEnabled: true }, { rls_backstop: "off", mcp_write_enabled: "on", viewer_mode: "member_id", default_ttl: "none" }],
  ])("agent_notes_config_info observes 1 with closed labels %j", async (info, attrs) => {
    const r = recordingMeter();
    registerAgentNotesConfigInfo(r.meter, { ...info, viewerMode: "member_id" });
    const obs: unknown[] = [];
    await r.gauges.get("agent_notes_config_info")!.callbacks[0]!({ observe: (v: number, a: unknown) => obs.push([v, a]) });
    expect(obs).toEqual([[1, attrs]]);
  });
});

describe("agent_notes_expiry_scheduler_info", () => {
  it.each([
    [{ enabled: true, expiryEnabled: true }, "running"],
    [{ enabled: false, expiryEnabled: true }, "idle_listener_off"],
    [{ enabled: true, expiryEnabled: false }, "idle_expiry_off"],
    [{ enabled: false, expiryEnabled: false }, "idle_listener_off"],
  ] as const)("flags %j observe 1 with only the closed state label %s (no tenant or member)", async (flags, state) => {
    const r = recordingMeter();
    registerAgentNotesSchedulerInfo(r.meter, schedulerInfoState(flags));
    const obs: unknown[] = [];
    await r.gauges.get("agent_notes_expiry_scheduler_info")!.callbacks[0]!({ observe: (v: number, a: unknown) => obs.push([v, a]) });
    expect(obs).toEqual([[1, { state }]]);
  });
});

describe("mcp memory tool instruments", () => {
  it("seeds every closed-enum series at 0: denied x 4 reasons, every other outcome with reason none", () => {
    const r = recordingMeter();
    createMemoryToolInstruments(r.meter);
    const zeros = r.adds.filter((a) => a.name === "mcp_memory_tool_calls_total");
    expect(zeros.every((a) => a.value === 0)).toBe(true);
    expect(zeros).toHaveLength(4 * (5 + 4));
    expect(zeros.map((a) => a.attrs)).toContainEqual({ tool: "knowhow_share", outcome: "denied", denied_reason: "not_owner" });
    expect(zeros.map((a) => a.attrs)).toContainEqual({ tool: "knowhow_my_memories", outcome: "unavailable", denied_reason: "none" });
  });

  it("onCall defaults denied_reason to none; onDuration records seconds on a histogram with unit s", () => {
    const r = recordingMeter();
    const m = createMemoryToolInstruments(r.meter);
    m.onCall("knowhow_remember", "ok");
    m.onCall("knowhow_forget", "denied", "no_capability");
    m.onDuration("knowhow_remember", 0.25, "ok");
    expect(r.adds.filter((a) => a.value > 0)).toEqual([
      { name: "mcp_memory_tool_calls_total", value: 1, attrs: { tool: "knowhow_remember", outcome: "ok", denied_reason: "none" } },
      { name: "mcp_memory_tool_calls_total", value: 1, attrs: { tool: "knowhow_forget", outcome: "denied", denied_reason: "no_capability" } },
    ]);
    expect(r.records).toEqual([{ name: "mcp_memory_tool_duration_seconds", value: 0.25, attrs: { tool: "knowhow_remember", outcome: "ok" } }]);
    expect(r.histograms).toEqual([{ name: "mcp_memory_tool_duration_seconds", opts: expect.objectContaining({ unit: "s" }) }]);
  });
});

describe("agent-notes gauges", () => {
  const none = { sampleInbox: async () => [], listTenantIds: async () => [] as string[], expiredBacklog: async () => ({ count: 0, oldestAgeSeconds: 0 }), noteCount: async () => ({ org: 0, private: 0, group: 0 }) };

  it("inbox gauges are fleet aggregates (sum pending, max oldest age) with no tenant label", async () => {
    const r = recordingMeter();
    registerAgentNotesGauges(r.meter, { ...none, sampleInbox: async () => [{ tenantId: "t1", pending: 7, oldestAgeSeconds: 42 }, { tenantId: "t2", pending: 3, oldestAgeSeconds: 90 }] });
    expect(r.created).toEqual([]); // no counters registered by the gauge wiring
    expect([...r.gauges.keys()].sort()).toEqual(["agent_notes_expired_pending_count", "agent_notes_inbox_pending", "agent_notes_note_count", "agent_notes_oldest_expired_age_seconds", "agent_notes_oldest_pending_age_seconds"]);
    await r.runBatch();
    expect(r.observations.filter((o) => o.gauge.includes("pending"))).toEqual([
      { gauge: "agent_notes_inbox_pending", value: 10, attrs: undefined },
      { gauge: "agent_notes_oldest_pending_age_seconds", value: 90, attrs: undefined },
    ]);
  });

  it("an empty backlog observes 0, and a failing inbox sample is reported and observes nothing", async () => {
    const r = recordingMeter();
    const failed: string[] = [];
    registerAgentNotesGauges(r.meter, { ...none, sampleInbox: async () => Promise.reject(new Error("db")), onSampleFailed: (g) => failed.push(g) });
    await expect(Promise.resolve(r.runBatch())).resolves.toBeUndefined();
    expect(r.observations.some((o) => o.gauge === "agent_notes_inbox_pending")).toBe(false);
    expect(failed).toEqual(["inbox"]);
  });

  it("note_count sums every listed tenant by visibility and skips one whose count fails", async () => {
    const r = recordingMeter();
    const failed: string[] = [];
    registerAgentNotesGauges(r.meter, {
      ...none,
      listTenantIds: async () => ["a", "b", "bad"],
      noteCount: async (t) => {
        if (t === "bad") throw new Error("db");
        return { org: 12, private: 3, group: 0 };
      },
      onSampleFailed: (g) => failed.push(g),
    });
    await r.runBatch();
    expect(r.observations.filter((o) => o.gauge === "agent_notes_note_count")).toEqual([
      { gauge: "agent_notes_note_count", value: 24, attrs: { visibility: "org" } },
      { gauge: "agent_notes_note_count", value: 6, attrs: { visibility: "private" } },
      { gauge: "agent_notes_note_count", value: 0, attrs: { visibility: "group" } },
    ]);
    expect(failed).toEqual(["note_count"]);
  });

  it("when no tenant can be read the sampled gauges are absent, not zero", async () => {
    const r = recordingMeter();
    const failed: string[] = [];
    registerAgentNotesGauges(r.meter, { ...none, listTenantIds: async () => Promise.reject(new Error("db")), onSampleFailed: (g) => failed.push(g) });
    await r.runBatch();
    expect(r.observations.filter((o) => !o.gauge.includes("inbox") && !o.gauge.includes("pending_age"))).toEqual([]);
    expect(failed).toEqual(["note_count", "expired_backlog"]);
  });

  it("logs when a sample holds more tenants than the cap, and reads only the cap", async () => {
    const r = recordingMeter();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const many = Array.from({ length: MAX_SAMPLED_TENANTS + 3 }, (_, i) => ({ tenantId: `t${i}`, pending: 1, oldestAgeSeconds: 1 }));
    registerAgentNotesGauges(r.meter, { ...none, sampleInbox: async () => many });
    await r.runBatch();
    expect(r.observations.find((o) => o.gauge === "agent_notes_inbox_pending")?.value).toBe(MAX_SAMPLED_TENANTS);
    expect(warn).toHaveBeenCalledWith("agent_notes.gauge_tenants_truncated", { gauge: "inbox", dropped: 3, cap: MAX_SAMPLED_TENANTS });
    warn.mockRestore();
  });
});

describe("expiry lifecycle observability", () => {
  it("the heartbeat gauge is absent until a tick finishes, then observes that Unix time", async () => {
    const r = recordingMeter();
    const m = createAgentNotesTelemetry(r.meter).metrics;
    const obs: number[] = [];
    const cb = r.gauges.get("agent_notes_expiry_last_tick_timestamp_seconds")!.callbacks[0]!;
    await cb({ observe: (v: number) => obs.push(v) });
    expect(obs).toEqual([]);
    m.expiryLastTick(1_700_000_000);
    await cb({ observe: (v: number) => obs.push(v) });
    expect(obs).toEqual([1_700_000_000]);
  });

  it("expired backlog gauges sum the count and take the max age over tenants, and a failing tenant is reported, not thrown", async () => {
    const r = recordingMeter();
    const failed: string[] = [];
    registerAgentNotesGauges(r.meter, {
      sampleInbox: async () => [],
      listTenantIds: async () => ["ok", "ok2", "bad"],
      noteCount: async () => ({ org: 0, private: 0, group: 0 }),
      expiredBacklog: async (t) => {
        if (t === "bad") throw new Error("db");
        return t === "ok" ? { count: 7, oldestAgeSeconds: 90 } : { count: 2, oldestAgeSeconds: 300 };
      },
      onSampleFailed: (g) => failed.push(g),
    });
    await r.runBatch();
    expect(r.observations.filter((o) => o.gauge.startsWith("agent_notes_expired") || o.gauge === "agent_notes_oldest_expired_age_seconds")).toEqual([
      { gauge: "agent_notes_expired_pending_count", value: 9, attrs: undefined },
      { gauge: "agent_notes_oldest_expired_age_seconds", value: 300, attrs: undefined },
    ]);
    expect(failed).toEqual(["expired_backlog"]);
  });

  it("delete delivery counts and records lag by source and visibility only", () => {
    const r = recordingMeter();
    createDeleteDeliveredInstruments(r.meter)(12, "agent-notes", "private");
    expect(r.adds).toEqual([{ name: "connectors_push_inbox_deletes_delivered_total", value: 1, attrs: { source: "agent-notes", visibility: "private" } }]);
    expect(r.records).toEqual([{ name: "connectors_push_inbox_delete_lag_seconds", value: 12, attrs: { source: "agent-notes", visibility: "private" } }]);
  });
});

describe("fix-up counters", () => {
  it("agent_key_revoked_total seeds actor=self|admin|member_removal at 0", () => {
    const r = recordingMeter();
    createAgentKeyRevokedCounter(r.meter);
    expect(r.adds.map((a) => a.attrs)).toEqual([{ actor: "self" }, { actor: "admin" }, { actor: "member_removal" }]);
    expect(r.adds.every((a) => a.value === 0)).toBe(true);
  });

  it("member-removal and admin-delete counters use the *_failures_total names and are seeded at 0", () => {
    const r = recordingMeter();
    createAccountsMemberCounters(r.meter);
    expect(r.created.sort()).toEqual(["accounts_member_removed_total", "agent_key_revoke_all_failures_total", "member_note_purge_failures_total", "memory_admin_delete_total"]);
    expect(r.adds.every((a) => a.value === 0)).toBe(true);
    expect(r.adds.filter((a) => a.name === "accounts_member_removed_total")).toHaveLength(4);
    expect(r.adds.filter((a) => a.name === "memory_admin_delete_total")).toHaveLength(2);
  });

  it("indexing_policy_stamp_errors_total counts by scope only; tenant and container reach the log", () => {
    const r = recordingMeter();
    const logs: Array<[string, Record<string, unknown>]> = [];
    const onError = createPolicyStampErrorHandler(r.meter, (m, f) => void logs.push([m, f]));
    expect(r.adds.map((a) => a.attrs)).toEqual([{ scope: "container" }, { scope: "tenant_default" }]);
    onError(new Error("boom"), { scope: "container", tenantId: "t1", source: "code", containerKey: "k" } as never);
    expect(r.adds.filter((a) => a.value > 0)).toEqual([{ name: "indexing_policy_stamp_errors_total", value: 1, attrs: { scope: "container" } }]);
    expect(logs[0]![1]).toMatchObject({ tenantId: "t1", containerKey: "k" });
  });

  it("agent_notes_rate_limited_total seeds credential, member, tenant and ip at 0", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter).metrics.rateLimited("member");
    expect(r.adds.filter((a) => a.name === "agent_notes_rate_limited_total" && a.value === 0).map((a) => (a.attrs as { scope: string }).scope).sort()).toEqual(["credential", "ip", "member", "tenant"]);
    expect(r.adds.filter((a) => a.name === "agent_notes_rate_limited_total" && a.value > 0)).toEqual([{ name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "member" } }]);
  });
});

describe("createMemoryCostingInstruments", () => {
  it("seeds every closed-enum series at 0 and never carries a tenant attribute", () => {
    const r = recordingMeter();
    createMemoryCostingInstruments(r.meter);
    expect(r.adds.every((a) => a.value === 0)).toBe(true);
    expect(r.created).not.toContain("memory_spend_limit_reached_total");
    expect(r.created).not.toContain("memory_costing_settings_denied_total");
    expect(r.adds.filter((a) => a.name === "memory_budget_stop_total").every((a) => ["observations", "reflect"].includes((a.attrs as { job: string }).job))).toBe(true);
    expect(r.adds.filter((a) => a.name === "memory_budget_stop_total" && (a.attrs as { job: string }).job === "observations").map((a) => (a.attrs as { reason: string }).reason).sort()).toEqual(["period_limit", "run_token_cap", "spend_unreadable", "unpriced_limit", "unpriced_no_cap"]);
    const fields = r.adds.filter((a) => a.name === "memory_settings_changed_total").map((a) => (a.attrs as { field: string }).field);
    expect(fields).toContain("observationsEnabled");
    expect(fields).toContain("defaultTtlDays");
    for (const a of r.adds) expect(Object.keys(a.attrs ?? {})).not.toContain("tenant_id");
  });

  it("each hook adds 1 with its single closed label", () => {
    const r = recordingMeter();
    const m = createMemoryCostingInstruments(r.meter);
    m.budgetStop("observations", "run_token_cap");
    m.settingsChanged("alertPct");
    m.budgetAlert("observations");
    m.budgetCheck("observations", "stop");
    m.budgetUnpricedOk("observations");
    m.budgetCheckDuration("observations", 0.01);
    m.updated();
    m.request("put", "forbidden");
    m.spendReadoutUnpriced();
    m.storeCall("get", 0.002, true);
    m.storeCall("set", 0.003, false);
    expect(r.records).toEqual([
      { name: "memory_budget_check_duration_seconds", value: 0.01, attrs: { job: "observations" } },
      { name: "memory_costing_store_duration_seconds", value: 0.002, attrs: { op: "get" } },
      { name: "memory_costing_store_duration_seconds", value: 0.003, attrs: { op: "set" } },
    ]);
    expect(r.adds.filter((a) => a.value > 0)).toEqual([
      { name: "memory_budget_stop_total", value: 1, attrs: { job: "observations", reason: "run_token_cap" } },
      { name: "memory_settings_changed_total", value: 1, attrs: { field: "alertPct" } },
      { name: "memory_budget_alert_total", value: 1, attrs: { job: "observations" } },
      { name: "memory_budget_checks_total", value: 1, attrs: { job: "observations", decision: "stop" } },
      { name: "memory_budget_unpriced_ok_total", value: 1, attrs: { job: "observations" } },
      { name: "memory_costing_updates_total", value: 1, attrs: undefined },
      { name: "memory_costing_requests_total", value: 1, attrs: { route: "put", outcome: "forbidden" } },
      { name: "memory_spend_readout_unpriced_total", value: 1, attrs: undefined },
      { name: "memory_costing_store_errors_total", value: 1, attrs: { op: "get" } },
    ]);
  });
});

describe("createObservationInstruments", () => {
  it("seeds every closed-enum series at 0 with no tenant, owner or note label", () => {
    const r = recordingMeter();
    createObservationInstruments(r.meter);
    expect(r.adds.every((a) => a.value === 0)).toBe(true);
    const labels = (n: string, k: string) => r.adds.filter((a) => a.name === n).map((a) => (a.attrs as Record<string, string>)[k]).sort();
    expect(labels("memory_observations_runs_total", "outcome")).toEqual(["error", "ok", "skipped_disabled", "skipped_interval", "stopped_budget"]);
    expect(labels("memory_observations_groups_total", "result")).toEqual(["deleted", "discarded", "refused_visibility", "rejected", "skipped_unchanged", "truncated", "written"]);
    expect(labels("memory_observations_evidence_dropped_total", "reason")).toEqual(["disputed", "expired", "forgotten", "group_gone", "owner_gone", "visibility_changed"]);
    expect(r.created).not.toContain("memory_observations_llm_errors_total");
    expect(r.created).not.toContain("memory_observations_notes_processed_total");
    expect(r.adds.filter((a) => a.name === "memory_observations_llm_calls_total")).toHaveLength(4 * MODEL_TIERS.length);
    expect(labels("memory_observations_stage_errors_total", "stage")).toEqual(["beliefs_list", "corpus", "delete", "grouping", "recorder", "settings", "upsert"]);
    for (const a of r.adds) expect(Object.keys(a.attrs ?? {}).filter((k) => /tenant|owner|ref|note|member/.test(k))).toEqual([]);
  });
  it("evidenceDropped adds its count to the reason label, owner_gone included", () => {
    const r = recordingMeter();
    createObservationInstruments(r.meter).evidenceDropped("owner_gone", 2);
    expect(r.adds.filter((a) => a.value > 0)).toEqual([{ name: "memory_observations_evidence_dropped_total", value: 2, attrs: { reason: "owner_gone" } }]);
  });
  it("hooks add with closed labels and map the run outcome names", () => {
    const r = recordingMeter();
    const m = createObservationInstruments(r.meter);
    m.run("completed");
    m.run("budget_stopped");
    m.group("written");
    m.evidenceDropped("disputed", 3);
    m.llmCall("observations_grouping", "ok", "indexing", 1.5, 120);
    m.llmCall("observations_belief", "error", "indexing", 2, 0);
    m.stageError("recorder");
    m.duration(3, "budget_stopped");
    m.corpusSize(42);
    m.observationsLastSuccess(1000);
    m.observationsTickShape?.(2, 3);
    m.runFinished(0);
    const live = r.adds.filter((a) => a.value > 0);
    expect(live).toContainEqual({ name: "memory_observations_runs_total", value: 1, attrs: { outcome: "ok" } });
    expect(live).toContainEqual({ name: "memory_observations_runs_total", value: 1, attrs: { outcome: "stopped_budget" } });
    expect(live).toContainEqual({ name: "memory_observations_evidence_dropped_total", value: 3, attrs: { reason: "disputed" } });
    expect(live).toContainEqual({ name: "memory_observations_tokens_total", value: 120, attrs: { call_site: "observations_grouping" } });
    expect(live).toContainEqual({ name: "memory_observations_llm_calls_total", value: 1, attrs: { call_site: "observations_belief", outcome: "error", tier: "indexing" } });
    expect(live).toContainEqual({ name: "memory_observations_stage_errors_total", value: 1, attrs: { stage: "recorder" } });
    // an errored call adds no tokens
    expect(live.filter((a) => a.name === "memory_observations_tokens_total")).toHaveLength(1);
    expect(r.records.filter((x) => /^memory_observations_(run_duration|llm_call_duration|corpus_notes|tick_duration|tenants_per_tick)/.test(x.name))).toEqual(
      expect.arrayContaining([
        { name: "memory_observations_run_duration_seconds", value: 3, attrs: { outcome: "stopped_budget" } },
        { name: "memory_observations_llm_call_duration_seconds", value: 1.5, attrs: { call_site: "observations_grouping", outcome: "ok" } },
        { name: "memory_observations_corpus_notes", value: 42 },
        { name: "memory_observations_tick_duration_seconds", value: 2 },
        { name: "memory_observations_tenants_per_tick", value: 3 },
      ]),
    );
    const gauge = r.gauges.get("memory_observations_last_success_timestamp_seconds")!;
    const obs: number[] = [];
    gauge.callbacks[0]!({ observe: (v: number) => obs.push(v) });
    expect(obs).toEqual([1000]);
  });
  it("the last-success and last-tick gauges are absent until the first event, like the expiry heartbeat", () => {
    const r = recordingMeter();
    const m = createObservationInstruments(r.meter);
    const obs: Record<string, number[]> = { success: [], tick: [] };
    const read = () => {
      obs.success = [];
      obs.tick = [];
      r.gauges.get("memory_observations_last_success_timestamp_seconds")!.callbacks[0]!({ observe: (v: number) => obs.success!.push(v) });
      r.gauges.get("memory_observations_last_tick_timestamp_seconds")!.callbacks[0]!({ observe: (v: number) => obs.tick!.push(v) });
    };
    read();
    expect(obs).toEqual({ success: [], tick: [] });
    m.observationsLastTick(2000);
    read();
    expect(obs).toEqual({ success: [], tick: [2000] });
  });
  it("scheduler state is running only with the listener flag on", () => {
    expect(observationsSchedulerState({ enabled: true })).toBe("running");
    expect(observationsSchedulerState({ enabled: false })).toBe("idle_listener_off");
  });
});

describe("createGroupReconcileInstruments", () => {
  it("seeds every closed-enum series at 0 and counts runs, ticks and reverted notes with no tenant, group, author or note label", () => {
    const r = recordingMeter();
    const m = createGroupReconcileInstruments(r.meter);
    const seeded = r.adds.filter((a) => a.value === 0).map((a) => `${a.name}${a.attrs ? JSON.stringify(a.attrs) : ""}`).sort();
    expect(seeded).toEqual([
      'agent_notes_group_reconcile_ticks_total{"outcome":"list_failed"}',
      'agent_notes_group_reconcile_ticks_total{"outcome":"ok"}',
      'agent_notes_group_reconcile_ticks_total{"outcome":"skipped_overlap"}',
      'agent_notes_group_reconcile_total{"outcome":"error"}',
      'agent_notes_group_reconcile_total{"outcome":"ok"}',
      'agent_notes_group_reconcile_total{"outcome":"partial"}',
      "memory_group_notes_reverted_total",
    ]);
    m.run("partial");
    m.reverted(3);
    m.tick("ok");
    const live = r.adds.filter((a) => a.value > 0);
    expect(live).toEqual([
      { name: "agent_notes_group_reconcile_total", value: 1, attrs: { outcome: "partial" } },
      { name: "memory_group_notes_reverted_total", value: 3 },
      { name: "agent_notes_group_reconcile_ticks_total", value: 1, attrs: { outcome: "ok" } },
    ]);
    for (const a of r.adds) for (const k of Object.keys(a.attrs ?? {})) expect(["outcome"]).toContain(k);
  });

  it("exports the last-tick gauge and a tenant-free orphan gauge that sums the tenants' latest readings", async () => {
    const r = recordingMeter();
    const m = createGroupReconcileInstruments(r.meter);
    expect(r.gauges.has("agent_notes_group_reconcile_last_tick_timestamp_seconds")).toBe(true);
    m.orphansPending("t1", 2);
    m.orphansPending("t2", 3);
    m.orphansPending("t1", 1);
    const obs: unknown[] = [];
    await r.gauges.get("agent_notes_group_orphans_pending")!.callbacks[0]!({ observe: (v: number, a?: unknown) => obs.push([v, a]) });
    expect(obs).toEqual([[4, undefined]]);
  });
});

describe("agent_notes_group_reconcile_scheduler_info", () => {
  it.each([[true, "running"], [false, "idle_listener_off"]] as const)("enabled=%s observes 1 with only state=%s", async (enabled, state) => {
    const r = recordingMeter();
    registerGroupReconcileSchedulerInfo(r.meter, { enabled });
    const obs: unknown[] = [];
    await r.gauges.get("agent_notes_group_reconcile_scheduler_info")!.callbacks[0]!({ observe: (v: number, a: unknown) => obs.push([v, a]) });
    expect(obs).toEqual([[1, { state }]]);
  });
});

describe("createReflectInstruments (plan-memory-reflect.md Phase 3)", () => {
  it("seeds every outcome at 0, names the three instruments, and uses the outcome label only", () => {
    const r = recordingMeter();
    createReflectInstruments(r.meter);
    expect(r.created).toEqual(["memory_reflect_calls_total", "memory_reflect_duration_seconds", "memory_reflect_sources_used", "memory_reflect_abstained_total"]);
    expect(r.adds.every((a) => a.value === 0)).toBe(true);
    const calls = r.adds.filter((a) => a.name === "memory_reflect_calls_total");
    expect(calls.map((a) => (a.attrs as { outcome: string }).outcome)).toEqual([...REFLECT_OUTCOMES]);
    expect(REFLECT_OUTCOMES).toContain("invalid");
    for (const a of calls) expect(Object.keys(a.attrs ?? {})).toEqual(["outcome"]);
    const abstained = r.adds.filter((a) => a.name === "memory_reflect_abstained_total");
    expect(abstained.map((a) => (a.attrs as { reason: string }).reason)).toEqual(["restricted_sources", "insufficient_sources", "synthesis_unavailable"]);
    for (const a of abstained) expect(Object.keys(a.attrs ?? {})).toEqual(["reason"]);
  });

  it("counts invalid calls and abstain reasons with closed single labels", () => {
    const r = recordingMeter();
    const i = createReflectInstruments(r.meter);
    const seeded = r.adds.length;
    i.onInvalid();
    i.onAbstain("synthesis_unavailable");
    i.onAbstain("insufficient_sources");
    expect(r.adds.slice(seeded)).toEqual([
      { name: "memory_reflect_calls_total", value: 1, attrs: { outcome: "invalid" } },
      { name: "memory_reflect_abstained_total", value: 1, attrs: { reason: "synthesis_unavailable" } },
      { name: "memory_reflect_abstained_total", value: 1, attrs: { reason: "insufficient_sources" } },
    ]);
  });

  it("increments the outcome counter, records duration only for outcomes that ran the gate, and sources for answers", () => {
    const r = recordingMeter();
    const i = createReflectInstruments(r.meter);
    const seeded = r.adds.length;
    i.onCall("answered", 1.5);
    i.onCall("disabled", 0);
    i.onCall("budget_exhausted", 0);
    i.onSources(3);
    i.onDenied();
    expect(r.adds.slice(seeded)).toEqual([
      { name: "memory_reflect_calls_total", value: 1, attrs: { outcome: "answered" } },
      { name: "memory_reflect_calls_total", value: 1, attrs: { outcome: "disabled" } },
      { name: "memory_reflect_calls_total", value: 1, attrs: { outcome: "budget_exhausted" } },
      { name: "memory_reflect_calls_total", value: 1, attrs: { outcome: "denied" } },
    ]);
    expect(r.records).toEqual([
      { name: "memory_reflect_duration_seconds", value: 1.5, attrs: { outcome: "answered" } },
      { name: "memory_reflect_sources_used", value: 3, attrs: undefined },
    ]);
  });

  it("never carries a tenant, member, key, query or note label", () => {
    const r = recordingMeter();
    const i = createReflectInstruments(r.meter);
    for (const o of REFLECT_OUTCOMES) i.onCall(o, 0.1);
    i.onSources(1);
    i.onInvalid();
    i.onAbstain("restricted_sources");
    const attrs = [...r.adds, ...r.records].flatMap((x) => Object.keys((x.attrs ?? {}) as object));
    expect([...new Set(attrs)].sort()).toEqual(["outcome", "reason"]);
  });
});

describe("group directory instruments (plan-memory-groups.md G5)", () => {
  it("seeds every outcome at 0, increments one outcome, and carries only the closed `outcome` label (no tenant, user, group, claim)", () => {
    const r = recordingMeter();
    const d = createGroupDirectoryInstruments(r.meter, () => 5_000_000);
    const seeded = r.adds.filter((a) => a.name === "accounts_group_directory_sync_total");
    expect(seeded.map((a) => a.attrs)).toEqual(DIRECTORY_SYNC_METRIC_OUTCOMES.map((outcome) => ({ outcome })));
    expect(seeded.every((a) => a.value === 0)).toBe(true);
    d.outcome("timeout");
    expect(r.adds.at(-1)).toEqual({ name: "accounts_group_directory_sync_total", value: 1, attrs: { outcome: "timeout" } });
    for (const a of r.adds) expect(Object.keys(a.attrs ?? {})).toEqual(["outcome"]);
  });

  it("the last-success gauge reads 0 until a sync succeeds, and failed outcomes never advance it", async () => {
    const r = recordingMeter();
    const d = createGroupDirectoryInstruments(r.meter, () => 5_000_000);
    const read = async () => {
      const obs: unknown[][] = [];
      await r.gauges.get("accounts_group_directory_last_success_timestamp_seconds")!.callbacks[0]!({ observe: (v: number, a: unknown) => obs.push([v, a]) });
      return obs;
    };
    expect(await read()).toEqual([[0, undefined]]);
    for (const o of ["unavailable", "timeout", "malformed", "error", "skipped_inactive"] as const) d.outcome(o);
    expect(await read()).toEqual([[0, undefined]]);
    d.outcome("synced");
    expect(await read()).toEqual([[5000, undefined]]);
  });
});
