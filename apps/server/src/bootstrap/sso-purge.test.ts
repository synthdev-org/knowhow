import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Meter } from "@opentelemetry/api";

import { SSO_PURGE_INTERVAL_MS, SSO_PURGE_TIMEOUT_MS, startSsoAttemptPurge } from "./sso-purge.js";

function fakeMeter() {
  const runs: Array<Record<string, string> | undefined> = [];
  const durations: Array<[number, Record<string, string> | undefined]> = [];
  let observe: (r: { observe: (v: number) => void }) => void = () => undefined;
  const meter = {
    createCounter: (name: string) => ({ add: (_v: number, a?: Record<string, string>) => { if (name === "knowhow.sso.purge.runs") runs.push(a); } }),
    createHistogram: () => ({ record: (v: number, a?: Record<string, string>) => void durations.push([v, a]) }),
    createObservableGauge: () => ({ addCallback: (cb: typeof observe) => { observe = cb; } }),
  } as unknown as Meter;
  const gauge = () => { let v = NaN; observe({ observe: (x) => { v = x; } }); return v; };
  return { meter, runs, durations, gauge };
}

describe("startSsoAttemptPurge", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("does nothing when the plugin has no purge", () => {
    const m = fakeMeter();
    startSsoAttemptPurge(undefined, m.meter);
    vi.advanceTimersByTime(SSO_PURGE_INTERVAL_MS * 2);
    expect(m.runs).toEqual([]);
  });

  it("counts a successful run and advances the last-success gauge", async () => {
    const m = fakeMeter();
    const stop = startSsoAttemptPurge(async () => undefined, m.meter);
    const before = m.gauge();
    await vi.advanceTimersByTimeAsync(SSO_PURGE_INTERVAL_MS);
    expect(m.runs).toEqual([{ outcome: "ok" }]);
    expect(m.durations).toEqual([[0, { outcome: "ok" }]]);
    expect(m.gauge()).toBeGreaterThan(before);
    stop();
  });

  it("counts a rejecting purge as error and keeps the gauge", async () => {
    const m = fakeMeter();
    const stop = startSsoAttemptPurge(async () => { throw new Error("db down"); }, m.meter);
    const before = m.gauge();
    await vi.advanceTimersByTimeAsync(SSO_PURGE_INTERVAL_MS);
    expect(m.runs).toEqual([{ outcome: "error" }]);
    expect(m.durations).toEqual([[0, { outcome: "error" }]]);
    expect(m.gauge()).toBe(before);
    stop();
  });

  it("counts a synchronous throw as error rather than crashing", async () => {
    const m = fakeMeter();
    const stop = startSsoAttemptPurge((() => { throw new Error("sync"); }) as () => Promise<void>, m.meter);
    await vi.advanceTimersByTimeAsync(SSO_PURGE_INTERVAL_MS);
    expect(m.runs).toEqual([{ outcome: "error" }]);
    stop();
  });

  it("counts a hung purge as timeout", async () => {
    const m = fakeMeter();
    const purge = vi.fn(() => new Promise<void>(() => {}));
    const stop = startSsoAttemptPurge(purge, m.meter);
    await vi.advanceTimersByTimeAsync(SSO_PURGE_INTERVAL_MS + SSO_PURGE_TIMEOUT_MS);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(m.runs).toEqual([{ outcome: "timeout" }]);
    expect(m.durations).toEqual([[SSO_PURGE_TIMEOUT_MS, { outcome: "timeout" }]]);
    stop();
  });
});
