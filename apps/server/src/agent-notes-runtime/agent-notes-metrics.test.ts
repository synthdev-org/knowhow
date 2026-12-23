// R21: one assertion per metric - name, label set and increment, read off a recording meter (the repo's fake-Meter
// convention, see projects-runtime-metrics.test.ts).
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { createAgentKeyRejectedCounter, createAgentNotesTelemetry, MAX_SAMPLED_TENANTS, registerAgentNotesGauges } from "./agent-notes-metrics.js";

type Add = { name: string; value: number; attrs?: Record<string, unknown> };

function recordingMeter() {
  const adds: Add[] = [];
  const created: string[] = [];
  const gauges = new Map<string, { observe: unknown[][]; callbacks: ((r: unknown) => unknown)[] }>();
  let batch: ((r: unknown) => unknown) | undefined;
  let batchGauges: unknown[] = [];
  const meter = {
    createCounter: (name: string) => {
      created.push(name);
      return { add: (value: number, attrs?: Record<string, unknown>) => adds.push({ name, value, ...(attrs && { attrs }) }) };
    },
    createObservableGauge: (name: string) => {
      const g = { name, addCallback: (cb: (r: unknown) => unknown) => gauges.get(name)!.callbacks.push(cb) };
      gauges.set(name, { observe: [], callbacks: [] });
      return g;
    },
    addBatchObservableCallback: (cb: (r: unknown) => unknown, g: unknown[]) => {
      batch = cb;
      batchGauges = g;
    },
  } as unknown as Meter;
  const observations: { gauge: string; value: number; attrs: unknown }[] = [];
  const result = { observe: (g: { name: string } | number, v: unknown, a?: unknown) => (typeof g === "number" ? observations.push({ gauge: "?", value: g, attrs: v }) : observations.push({ gauge: g.name, value: v as number, attrs: a })) };
  return { meter, adds, created, gauges, observations, result, runBatch: () => batch!(result), batchGauges: () => batchGauges };
}

describe("agent-notes counters", () => {
  const cases: [string, (m: ReturnType<typeof createAgentNotesTelemetry>["metrics"]) => void, Add][] = [
    ["agent_notes_accepted_total", (m) => m.accepted(), { name: "agent_notes_accepted_total", value: 1 }],
    ["agent_notes_forgotten_total", (m) => m.forgotten(), { name: "agent_notes_forgotten_total", value: 1 }],
    ["agent_notes_rejected_total{reason}", (m) => m.rejected("possible_secret"), { name: "agent_notes_rejected_total", value: 1, attrs: { reason: "possible_secret" } }],
    ["agent_notes_rate_limited_total{scope=ip}", (m) => m.rateLimited("ip"), { name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "ip" } }],
    ["agent_notes_rate_limited_total{scope=credential}", (m) => m.rateLimited("credential"), { name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "credential" } }],
    ["agent_notes_rate_limited_total{scope=tenant}", (m) => m.rateLimited("tenant"), { name: "agent_notes_rate_limited_total", value: 1, attrs: { scope: "tenant" } }],
    ["agent_notes_limit_reached_total{scope=tenant}", (m) => m.limitReached("tenant"), { name: "agent_notes_limit_reached_total", value: 1, attrs: { scope: "tenant" } }],
    ["agent_notes_limit_reached_total{scope=author}", (m) => m.limitReached("author"), { name: "agent_notes_limit_reached_total", value: 1, attrs: { scope: "author" } }],
    ["agent_notes_inbox_backlog_total", (m) => m.inboxBacklog(), { name: "agent_notes_inbox_backlog_total", value: 1 }],
    ["agent_notes_secret_rejected_total", (m) => m.secretRejected(), { name: "agent_notes_secret_rejected_total", value: 1 }],
    ["agent_notes_push_error_total", (m) => m.pushError(), { name: "agent_notes_push_error_total", value: 1 }],
    ["agent_notes_disputes_total", (m) => m.disputesWritten(), { name: "agent_notes_disputes_total", value: 1 }],
    ["agent_notes_anchored_total", (m) => m.anchoredWritten(), { name: "agent_notes_anchored_total", value: 1 }],
  ];
  it.each(cases)("%s", (_label, emit, expected) => {
    const r = recordingMeter();
    emit(createAgentNotesTelemetry(r.meter).metrics);
    expect(r.adds).toEqual([expected]);
  });

  it("push_inbox_parked_purged_total{source} adds the purged count", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter).parkedPurged("agent-notes", 4);
    expect(r.adds).toEqual([{ name: "push_inbox_parked_purged_total", value: 4, attrs: { source: "agent-notes" } }]);
  });

  it("push_inbox_parked_purge_failures_total{source} and agent_notes_gauge_sample_failures_total{gauge} increment", () => {
    const r = recordingMeter();
    const t = createAgentNotesTelemetry(r.meter);
    t.parkedPurgeFailed("agent-notes");
    t.gaugeSampleFailed("inbox");
    expect(r.adds).toEqual([
      { name: "push_inbox_parked_purge_failures_total", value: 1, attrs: { source: "agent-notes" } },
      { name: "agent_notes_gauge_sample_failures_total", value: 1, attrs: { gauge: "inbox" } },
    ]);
  });

  it("the tick-capped debug counter increments", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter).tickCapped();
    expect(r.adds).toEqual([{ name: "agent_notes_drain_tick_capped_total", value: 1 }]);
  });

  it("agent_key_rejected_total{reason} is the counter identity's resolver adds to", () => {
    const r = recordingMeter();
    createAgentKeyRejectedCounter(r.meter).add(1, { reason: "expired" });
    expect(r.adds.filter((a) => a.value > 0)).toEqual([{ name: "agent_key_rejected_total", value: 1, attrs: { reason: "expired" } }]);
    expect(r.adds.filter((a) => a.value === 0).map((a) => a.attrs)).toEqual([{ reason: "expired" }, { reason: "revoked" }, { reason: "unknown" }]);
  });

  it("every counter name is in the agent_notes_* namespace or is a named cross-module metric", () => {
    const r = recordingMeter();
    createAgentNotesTelemetry(r.meter);
    for (const n of r.created) expect(n).toMatch(/^(agent_notes_[a-z_]+_total|push_inbox_parked_purge(d|_failures)_total)$/);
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

describe("agent-notes gauges", () => {
  it("agent_notes_inbox_pending and agent_notes_oldest_pending_age_seconds are gauges observed per tenant, not counters", async () => {
    const r = recordingMeter();
    registerAgentNotesGauges(r.meter, { sampleInbox: async () => [{ tenantId: "t1", pending: 7, oldestAgeSeconds: 42 }], recentTenants: () => [], noteCount: async () => 0 });
    expect(r.created).toEqual([]); // no counters registered by the gauge wiring
    expect([...r.gauges.keys()].sort()).toEqual(["agent_notes_inbox_pending", "agent_notes_note_count", "agent_notes_oldest_pending_age_seconds"]);
    await r.runBatch();
    expect(r.observations).toEqual([
      { gauge: "agent_notes_inbox_pending", value: 7, attrs: { tenant_id: "t1" } },
      { gauge: "agent_notes_oldest_pending_age_seconds", value: 42, attrs: { tenant_id: "t1" } },
    ]);
  });

  it("agent_notes_note_count samples recently active tenants and skips one whose count fails", async () => {
    const r = recordingMeter();
    registerAgentNotesGauges(r.meter, {
      sampleInbox: async () => [],
      recentTenants: () => ["ok", "bad"],
      noteCount: async (t) => {
        if (t === "bad") throw new Error("db");
        return 12;
      },
    });
    const obs: unknown[] = [];
    await r.gauges.get("agent_notes_note_count")!.callbacks[0]!({ observe: (v: number, a: unknown) => obs.push([v, a]) });
    expect(obs).toEqual([[12, { tenant_id: "ok" }]]);
  });

  it("a failing inbox sample never throws into the SDK and is reported", async () => {
    const r = recordingMeter();
    const failed: string[] = [];
    registerAgentNotesGauges(r.meter, { sampleInbox: async () => Promise.reject(new Error("db")), recentTenants: () => [], noteCount: async () => 0, onSampleFailed: (g) => failed.push(g) });
    await expect(Promise.resolve(r.runBatch())).resolves.toBeUndefined();
    expect(r.observations).toEqual([]);
    expect(failed).toEqual(["inbox"]);
  });
});
