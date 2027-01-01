import type { Meter } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIT_TICK_HARD_CEILING_MS, AUDIT_TICK_INTERVAL_MS, AUDIT_TICK_TIMEOUT_MS, startAuditTick } from "./audit-tick.js";

function fakeMeter() {
  const durations: Array<[string, number]> = [];
  const runs: Array<Record<string, string> | undefined> = [];
  const names: string[] = [];
  const seeded: Array<Record<string, string> | undefined> = [];
  const meter = { createCounter: (name: string) => (names.push(name), { add: (v: number, a?: Record<string, string>) => void (v === 0 ? seeded : runs).push(a) }), createHistogram: (name: string) => ({ record: (v: number) => void durations.push([name, v]) }) } as unknown as Meter;
  return { meter, runs, names, seeded, durations };
}

describe("startAuditTick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("registers no timer and no counter without an audit facet", () => {
    const m = fakeMeter();

    startAuditTick(undefined, m.meter);
    vi.advanceTimersByTime(AUDIT_TICK_INTERVAL_MS * 3);

    expect(vi.getTimerCount()).toBe(0);
    expect(m.names).toEqual([]);
  });

  it("seeds every outcome at 0 so absent and zero differ", () => {
    const m = fakeMeter();

    startAuditTick(async () => undefined, m.meter)();

    expect(m.seeded).toEqual([{ outcome: "ok" }, { outcome: "failed" }, { outcome: "timeout" }, { outcome: "skipped" }, { outcome: "reclaimed" }]);
    expect(m.runs).toEqual([]);
  });

  it("calls the tick with no arguments every 15 s and counts ok", async () => {
    const m = fakeMeter();
    const tick = vi.fn(async (..._args: unknown[]) => undefined);
    const stop = startAuditTick(tick, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 2);

    expect(tick.mock.calls).toEqual([[], []]);
    expect(m.runs).toEqual([{ outcome: "ok" }, { outcome: "ok" }]);
    expect(m.names).toEqual(["knowhow.accounts.audit.tick"]);
    stop();
  });

  it("leaves no timer of a settled call behind but the interval", async () => {
    const stop = startAuditTick(async () => undefined, fakeMeter().meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);

    expect(vi.getTimerCount()).toBe(1);
    stop();
  });

  it("clears its timer on stop and starts no tick afterwards", async () => {
    const tick = vi.fn(async () => undefined);
    const stop = startAuditTick(tick, fakeMeter().meter);
    expect(vi.getTimerCount()).toBe(1);

    stop();
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 3);

    expect(vi.getTimerCount()).toBe(0);
    expect(tick).not.toHaveBeenCalled();
  });

  it("counts a rejection and a synchronous throw as failed without crashing", async () => {
    for (const tick of [async () => { throw new Error("db"); }, () => { throw new Error("sync"); }]) {
      const m = fakeMeter();
      const stop = startAuditTick(tick as never, m.meter);

      await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);

      expect(m.runs).toEqual([{ outcome: "failed" }]);
      stop();
    }
  });

  it("times a hung tick out once, skips later intervals and never starts a second call while it is outstanding", async () => {
    const m = fakeMeter();
    let started = 0;
    const stop = startAuditTick(() => { started += 1; return new Promise<void>(() => undefined); }, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 10);

    expect(started).toBe(1);
    expect(m.runs.filter((r) => r?.outcome === "timeout")).toHaveLength(1);
    expect(m.runs.filter((r) => r?.outcome === "skipped")).toHaveLength(9);
    stop();
  });

  it("frees the slot only when the late call settles, and counts that settle nowhere", async () => {
    const m = fakeMeter();
    const settle: Array<() => void> = [];
    let started = 0;
    const stop = startAuditTick(() => { started += 1; return new Promise<void>((r) => settle.push(r)); }, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 3); // started at 15 s, timeout at 40 s, skipped at 30 s
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 2); // 45 s and 60 s: still outstanding after the timeout
    expect(started).toBe(1);
    settle[0]!();
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);

    expect(started).toBe(2);
    expect(m.runs.filter((r) => r?.outcome === "ok")).toHaveLength(0);
    expect(m.runs.filter((r) => r?.outcome === "timeout")).toHaveLength(1);
    expect(m.runs.filter((r) => r?.outcome === "reclaimed")).toHaveLength(0);
    stop();
  });

  it("warns at most once a minute, with the seconds the call has been outstanding and no error text", async () => {
    const m = fakeMeter();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stop = startAuditTick(() => new Promise<void>(() => undefined), m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 16); // 240 s: skipped from 30 s on, before the ceiling

    expect(warn.mock.calls.map((c) => c[1])).toEqual([{ outstandingSeconds: 15 }, { outstandingSeconds: 75 }, { outstandingSeconds: 135 }, { outstandingSeconds: 195 }]);
    stop();
  });

  it("fixes the hard ceiling at ten times the timeout", () => {
    expect(AUDIT_TICK_HARD_CEILING_MS).toBe(10 * AUDIT_TICK_TIMEOUT_MS);
  });

  it("gives up on a call that never settles after the hard ceiling: counts reclaimed once, warns once and starts the next call", async () => {
    const m = fakeMeter();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let started = 0;
    const stop = startAuditTick(() => { started += 1; return new Promise<void>(() => undefined); }, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS + AUDIT_TICK_HARD_CEILING_MS - 1);
    expect(started).toBe(1);
    expect(m.runs.filter((r) => r?.outcome === "reclaimed")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(m.runs.filter((r) => r?.outcome === "reclaimed")).toHaveLength(1);
    expect(m.runs.filter((r) => r?.outcome === "timeout")).toHaveLength(1);
    expect(warn.mock.calls.filter((c) => c[0] === "audit: plugin tick abandoned after the hard ceiling")).toEqual([["audit: plugin tick abandoned after the hard ceiling", { ceilingSeconds: 250 }]]);
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);
    expect(started).toBe(2);
    stop();
  });

  it("does not let the abandoned call's late settle free, or be counted against, the run that replaced it", async () => {
    const m = fakeMeter();
    const settle: Array<() => void> = [];
    let started = 0;
    const stop = startAuditTick(() => { started += 1; return new Promise<void>((r) => settle.push(r)); }, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS + AUDIT_TICK_HARD_CEILING_MS + AUDIT_TICK_INTERVAL_MS); // run 1 reclaimed, run 2 started
    expect(started).toBe(2);
    const counted = m.runs.length;
    settle[0]!();
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 2);

    expect(started).toBe(2); // run 2 still holds the slot
    expect(m.runs.slice(counted).map((r) => r?.outcome)).toEqual(["skipped", "timeout", "skipped"]); // run 2's own timeout; the late settle of run 1 adds nothing
    settle[1]!();
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);
    expect(started).toBe(3);
    stop();
  });

  it("does not count reclaimed for a call that settles between the timeout and the ceiling", async () => {
    const m = fakeMeter();
    const settle: Array<() => void> = [];
    const stop = startAuditTick(() => new Promise<void>((r) => settle.push(r)), m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS + AUDIT_TICK_HARD_CEILING_MS - 1_000);
    settle[0]!();
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_HARD_CEILING_MS);

    expect(m.runs.filter((r) => r?.outcome === "reclaimed")).toHaveLength(0);
    stop();
  });

  it("survives a meter that throws when reclaimed is counted from the timer callback", async () => {
    const meter = { createCounter: () => ({ add: (v: number, a?: { outcome: string }) => { if (v > 0 && a?.outcome === "reclaimed") throw new Error("meter down"); } }), createHistogram: () => ({ record: () => undefined }) } as unknown as Meter;
    const stop = startAuditTick(() => new Promise<void>(() => undefined), meter);

    await expect(vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS + AUDIT_TICK_HARD_CEILING_MS + AUDIT_TICK_INTERVAL_MS)).resolves.not.toThrow();

    stop();
  });

  it("does not count a late rejection after the timeout a second time", async () => {
    const m = fakeMeter();
    let reject!: (e: Error) => void;
    const stop = startAuditTick(() => new Promise<void>((_r, rej) => { reject = rej; }), m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS + AUDIT_TICK_TIMEOUT_MS);
    reject(new Error("PLANTED"));
    await vi.advanceTimersByTimeAsync(1);

    expect(m.runs.filter((r) => r?.outcome === "failed")).toHaveLength(0);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("PLANTED");
    stop();
  });

  it("survives a meter that throws when a skipped interval is counted", async () => {
    const meter = { createCounter: () => ({ add: (v: number, a?: { outcome: string }) => { if (v > 0 && a?.outcome === "skipped") throw new Error("meter down"); } }), createHistogram: () => ({ record: () => undefined }) } as unknown as Meter;
    const stop = startAuditTick(() => new Promise<void>(() => undefined), meter);

    await expect(vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 3)).resolves.not.toThrow();

    stop();
  });

  it("survives a meter that throws when a timeout is counted from the timer callback", async () => {
    const meter = { createCounter: () => ({ add: (v: number) => { if (v > 0) throw new Error("meter down"); } }), createHistogram: () => ({ record: () => undefined }) } as unknown as Meter;
    const stop = startAuditTick(() => new Promise<void>(() => undefined), meter);

    await expect(vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS + AUDIT_TICK_TIMEOUT_MS + 1)).resolves.not.toThrow();

    stop();
  });

  it("stops when asked", async () => {
    const m = fakeMeter();
    const tick = vi.fn(async () => undefined);
    startAuditTick(tick, m.meter)();

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 3);

    expect(tick).not.toHaveBeenCalled();
  });

  it("records the real duration of a tick when it settles, ok, failed or late after the timeout", async () => {
    const m = fakeMeter();
    const delays = [2000, 2000, 30_000];
    let n = 0;
    const stop = startAuditTick(() => new Promise<void>((resolve, reject) => setTimeout(() => (n === 2 ? reject(new Error("db")) : resolve()), delays[n++] ?? 0)), m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 5);

    expect(m.durations.slice(0, 3)).toEqual([["knowhow.accounts.audit.tick.duration", 2], ["knowhow.accounts.audit.tick.duration", 2], ["knowhow.accounts.audit.tick.duration", 30]]);
    stop();
  });

  it("logs a failing tick once a minute with the outcome, elapsedMs and how many lines it held back", async () => {
    const m = fakeMeter();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startAuditTick(async () => { throw new Error("db"); }, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 8); // failures at 15, 30, 45, 60, 75, 90, 105, 120 s

    expect(m.runs.filter((r) => r?.outcome === "failed")).toHaveLength(8);
    expect(error.mock.calls.map((c) => c[1])).toEqual([
      { outcome: "failed", elapsedMs: 0, suppressed: 0, error: "Error" },
      { outcome: "failed", elapsedMs: 0, suppressed: 3, error: "Error" },
    ]);
    stop();
  });
});
