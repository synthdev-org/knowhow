import type { AuditEvent } from "@knowhow/tier1-ports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginAuditEmitter } from "./plugin-audit-emitter.js";

const event = (n = 0): AuditEvent => ({
  schemaVersion: 1, eventId: `e${n}`, occurredAt: "2026-01-01T00:00:00.000Z", tenantId: "t1", actor: { userId: "u1", role: "admin" },
  action: "POST /x", outcome: "success", status: 200, targetIds: [],
});

function setup(record: (input: { tenantId: string; events: AuditEvent[] }) => Promise<{ ok: true } | { ok: false; reason: "unavailable" }>, extra: { maxInFlight?: number } = {}) {
  const counts: string[] = [];
  const emitter = new PluginAuditEmitter({ sink: { record }, counter: { add: (n, a) => void (n > 0 && counts.push(a?.outcome ?? "")) }, warn: () => undefined, ...extra });
  return { emitter, counts };
}

describe("PluginAuditEmitter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns synchronously and hands the sink exactly one event with its tenant", async () => {
    const record = vi.fn(() => Promise.resolve({ ok: true as const }));
    const { emitter, counts } = setup(record);

    expect(emitter.emit(event())).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);

    expect(record).toHaveBeenCalledWith({ tenantId: "t1", events: [event()] });
    expect(counts).toEqual(["sent"]);
  });

  it("counts a rejection, a synchronous throw and ok:false as failed, and never throws", async () => {
    for (const record of [() => Promise.reject(new Error("boom")), () => { throw new Error("sync"); }, () => Promise.resolve({ ok: false as const, reason: "unavailable" as const })]) {
      const { emitter, counts } = setup(record as never);

      expect(() => emitter.emit(event())).not.toThrow();
      await vi.advanceTimersByTimeAsync(0);

      expect(counts).toEqual(["failed"]);
    }
  });

  it("counts a hang as timeout once after 3 s, even if it settles later", async () => {
    let settle!: (v: { ok: true }) => void;
    const { emitter, counts } = setup(() => new Promise((r) => (settle = r)));

    emitter.emit(event());
    await vi.advanceTimersByTimeAsync(2999);
    expect(counts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    settle({ ok: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(counts).toEqual(["timeout"]);
  });

  it("drops the 33rd concurrent call and keeps the slot of a timed-out call until it settles", async () => {
    const settles: ((v: { ok: true }) => void)[] = [];
    const record = vi.fn(() => new Promise<{ ok: true }>((r) => settles.push(r)));
    const { emitter, counts } = setup(record);

    for (let i = 0; i < 32; i++) emitter.emit(event(i));
    emitter.emit(event(32));
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(32);
    expect(counts).toEqual(["dropped"]);

    // All 32 hit the budget; the slots are still held because the plugin never settled.
    await vi.advanceTimersByTimeAsync(3000);
    emitter.emit(event(33));
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(32);

    settles[0]!({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    emitter.emit(event(34));
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(33);
  });

  it("never throws for an event it cannot read, counts it failed and keeps no slot", async () => {
    const record = vi.fn(() => Promise.resolve({ ok: true as const }));
    const { emitter, counts } = setup(record, { maxInFlight: 1 });
    const unreadable = { get tenantId(): string { throw new Error("hostile getter"); } } as unknown as AuditEvent;

    expect(() => emitter.emit(unreadable)).not.toThrow();
    emitter.emit(event());
    await vi.advanceTimersByTimeAsync(0);

    expect(counts).toEqual(["failed", "sent"]);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("survives a broken counter", async () => {
    const emitter = new PluginAuditEmitter({ sink: { record: () => Promise.resolve({ ok: true }) }, counter: { add: () => { throw new Error("meter"); } }, warn: () => undefined });

    expect(() => emitter.emit(event())).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("warns with the tenant for each failing outcome, at most once a minute per outcome, and reports how many it held back", async () => {
    const warns: Record<string, unknown>[] = [];
    const emitter = new PluginAuditEmitter({
      sink: { record: () => Promise.reject(new Error("event-content-leak")) }, warn: (_m, f) => void warns.push(f),
    });

    for (let i = 0; i < 3; i++) emitter.emit(event(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(warns).toEqual([{ outcome: "failed", tenantId: "t1", suppressed: 0, error: "Error" }]);

    await vi.advanceTimersByTimeAsync(60_000);
    emitter.emit(event(9));
    await vi.advanceTimersByTimeAsync(0);
    expect(warns[1]).toMatchObject({ outcome: "failed", suppressed: 2 });
    expect(JSON.stringify(warns)).not.toContain("event-content-leak");
  });

  it("warns for timeout and dropped with the tenant, and not again when the timed-out call later fails", async () => {
    const warns: Record<string, unknown>[] = [];
    const settles: ((v: { ok: false; reason: "unavailable" }) => void)[] = [];
    const emitter = new PluginAuditEmitter({
      sink: { record: () => new Promise((r) => settles.push(r as never)) }, maxInFlight: 1, budgetMs: 100, warn: (_m, f) => void warns.push(f),
    });

    emitter.emit(event(1));
    emitter.emit(event(2));
    await vi.advanceTimersByTimeAsync(100);
    settles[0]!({ ok: false, reason: "unavailable" });
    await vi.advanceTimersByTimeAsync(0);

    expect(warns.map((w) => [w.outcome, w.tenantId])).toEqual([["dropped", "t1"], ["timeout", "t1"]]);
  });

  it("counts a timed-out call that later fails or rejects once, as timeout", async () => {
    for (const late of [(r: (v: unknown) => void) => r({ ok: false, reason: "unavailable" }), undefined]) {
      let settle!: (v: unknown) => void;
      let fail!: (e: Error) => void;
      const { emitter, counts } = setup(() => new Promise((r, j) => { settle = r; fail = j; }) as never);

      emitter.emit(event());
      await vi.advanceTimersByTimeAsync(3000);
      if (late) late(settle);
      else fail(new Error("late"));
      await vi.advanceTimersByTimeAsync(0);

      expect(counts).toEqual(["timeout"]);
    }
  });

  it("reclaims the slot of a call that never settles after 10 budgets, counts reclaimed, and keeps accepting events", async () => {
    const warns: Record<string, unknown>[] = [];
    const record = vi.fn(() => new Promise<never>(() => undefined));
    const counts: string[] = [];
    const reclaimed: number[] = [];
    const emitter = new PluginAuditEmitter({ sink: { record }, maxInFlight: 2, reclaimedCounter: { add: (n) => void (n > 0 && reclaimed.push(n)) }, counter: { add: (n, a) => void (n > 0 && counts.push(a?.outcome ?? "")) }, warn: (_m, f) => void warns.push(f) });

    emitter.emit(event(1));
    emitter.emit(event(2));
    emitter.emit(event(3));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(counts).toEqual(["dropped", "timeout", "timeout"]);
    await vi.advanceTimersByTimeAsync(1);
    emitter.emit(event(4));
    await vi.advanceTimersByTimeAsync(0);

    // The reclaim is on its own counter: the outcomes still sum to the events offered (3 calls + 1 dropped here, plus event 4).
    expect(counts).toEqual(["dropped", "timeout", "timeout"]);
    expect(reclaimed).toEqual([1, 1]);
    expect(record).toHaveBeenCalledTimes(3);
    expect(warns.map((w) => w.outcome)).toContain("reclaimed");
  });

  it("does not free a second slot when a reclaimed call finally settles", async () => {
    const settles: Array<() => void> = [];
    const record = vi.fn(() => new Promise<{ ok: true }>((r) => settles.push(() => r({ ok: true }))));
    const { emitter, counts } = setup(record, { maxInFlight: 2 });

    emitter.emit(event(1));
    await vi.advanceTimersByTimeAsync(30_000); // reclaimed
    emitter.emit(event(2));
    emitter.emit(event(3)); // slots: event 2 and event 3 are now in flight
    await vi.advanceTimersByTimeAsync(0);
    settles[0]!(); // the reclaimed call settles late: must release nothing
    await vi.advanceTimersByTimeAsync(0);
    emitter.emit(event(4));
    await vi.advanceTimersByTimeAsync(0);

    expect(record).toHaveBeenCalledTimes(3);
    expect(counts.filter((c) => c === "dropped")).toHaveLength(1);
  });

  it("survives a throwing warn", async () => {
    const emitter = new PluginAuditEmitter({ sink: { record: () => Promise.reject(new Error("x")) }, warn: () => { throw new Error("log"); } });

    expect(() => emitter.emit(event())).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("seeds every closed series at 0, and exposes the held slots", async () => {
    const seeded: Array<[number, unknown]> = [];
    const reclaimedSeed: number[] = [];
    const emitter = new PluginAuditEmitter({ sink: { record: () => new Promise<never>(() => undefined) }, counter: { add: (n, a) => void seeded.push([n, a]) }, reclaimedCounter: { add: (n) => void reclaimedSeed.push(n) }, warn: () => undefined });

    expect(seeded).toEqual(["sent", "failed", "timeout", "dropped", "capture_failed"].map((outcome) => [0, { outcome }]));
    expect(reclaimedSeed).toEqual([0]);
    expect(emitter.inFlightSlots).toBe(0);
    emitter.emit(event(1));
    emitter.emit(event(2));
    expect(emitter.inFlightSlots).toBe(2);
  });

  describe("duration histogram", () => {
    const recorded = (record: Parameters<typeof setup>[0]) => {
      const durations: Array<[number, unknown]> = [];
      const emitter = new PluginAuditEmitter({ sink: { record }, warn: () => undefined, durationHistogram: { record: (v, a) => void durations.push([v, a]) } });
      return { emitter, durations };
    };

    it("records how long a call really took, by result, on ok, failed and rejected calls", async () => {
      const slow = (ok: boolean) => () => new Promise<never>((r) => setTimeout(() => r((ok ? { ok: true } : { ok: false, reason: "unavailable" }) as never), 500));
      const okRun = recorded(slow(true));
      okRun.emitter.emit(event());
      await vi.advanceTimersByTimeAsync(500);
      const failedRun = recorded(slow(false));
      failedRun.emitter.emit(event());
      await vi.advanceTimersByTimeAsync(500);
      const rejected = recorded(() => Promise.reject(new Error("x")));
      rejected.emitter.emit(event());
      await vi.advanceTimersByTimeAsync(0);

      expect(okRun.durations).toEqual([[0.5, { result: "ok" }]]);
      expect(failedRun.durations).toEqual([[0.5, { result: "failed" }]]);
      expect(rejected.durations).toEqual([[0, { result: "failed" }]]);
    });

    it("records the late settle of a call that already counted timeout, once", async () => {
      const { emitter, durations } = recorded(() => new Promise((r) => setTimeout(() => r({ ok: true as const }), 5000)));

      emitter.emit(event());
      await vi.advanceTimersByTimeAsync(3001);
      expect(durations).toEqual([]);
      await vi.advanceTimersByTimeAsync(2000);

      expect(durations).toEqual([[5, { result: "ok" }]]);
    });

    it("survives a throwing histogram", async () => {
      const emitter = new PluginAuditEmitter({ sink: { record: () => Promise.resolve({ ok: true as const }) }, durationHistogram: { record: () => { throw new Error("meter"); } } });

      expect(() => emitter.emit(event())).not.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(emitter.inFlightSlots).toBe(0);
    });
  });
});
