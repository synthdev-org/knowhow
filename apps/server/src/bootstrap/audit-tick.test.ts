import type { Meter } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIT_TICK_INTERVAL_MS, AUDIT_TICK_TIMEOUT_MS, startAuditTick } from "./audit-tick.js";

function fakeMeter() {
  const runs: Array<Record<string, string> | undefined> = [];
  const names: string[] = [];
  const meter = { createCounter: (name: string) => (names.push(name), { add: (_v: number, a?: Record<string, string>) => void runs.push(a) }) } as unknown as Meter;
  return { meter, runs, names };
}

describe("startAuditTick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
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

  it("counts a rejection and a synchronous throw as failed without crashing", async () => {
    for (const tick of [async () => { throw new Error("db"); }, () => { throw new Error("sync"); }]) {
      const m = fakeMeter();
      const stop = startAuditTick(tick as never, m.meter);

      await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);

      expect(m.runs).toEqual([{ outcome: "failed" }]);
      stop();
    }
  });

  it("times a hung tick out, never overlaps, and runs again after", async () => {
    const m = fakeMeter();
    let started = 0;
    const stop = startAuditTick(() => { started += 1; return new Promise<void>(() => undefined); }, m.meter);

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 1); // first run starts
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS); // still running: skipped
    expect(started).toBe(1);
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_TIMEOUT_MS);

    expect(m.runs).toContainEqual({ outcome: "timeout" });
    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS);
    expect(started).toBeGreaterThan(1);
    stop();
  });

  it("stops when asked", async () => {
    const m = fakeMeter();
    const tick = vi.fn(async () => undefined);
    startAuditTick(tick, m.meter)();

    await vi.advanceTimersByTimeAsync(AUDIT_TICK_INTERVAL_MS * 3);

    expect(tick).not.toHaveBeenCalled();
  });
});
