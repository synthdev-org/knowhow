// Unit tests for `ReconciliationScheduler` (spec-reconciliation.md decision
// 8, "Cadence": "its own loop, own config"). Mirrors
// community-detection-scheduler.test.ts's classification/structure exactly
// (rule-testing rule 7 — nothing real is involved when a fake
// `scheduleTick` is injected, so this is a unit suite) and rule 6 (no
// sleep-based waits — every scenario below drives ticks deterministically).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ReconciliationScheduler,
  nodeReconciliationIntervalTick,
  type ReconciliationRunner,
  type ScheduleReconciliationTick,
  type ScheduledReconciliationTick,
} from "./reconciliation-scheduler.js";

function fakeScheduleTick(): {
  scheduleTick: ScheduleReconciliationTick;
  fireTick: () => void;
  cancelCalls: () => number;
  capturedIntervalMs: () => number | null;
} {
  let callback: (() => void) | null = null;
  let cancelCalls = 0;
  let capturedIntervalMs: number | null = null;

  const scheduleTick: ScheduleReconciliationTick = (cb, intervalMs) => {
    callback = cb;
    capturedIntervalMs = intervalMs;
    const handle: ScheduledReconciliationTick = {
      cancel: () => {
        cancelCalls += 1;
      },
    };
    return handle;
  };

  return {
    scheduleTick,
    fireTick: () => callback?.(),
    cancelCalls: () => cancelCalls,
    capturedIntervalMs: () => capturedIntervalMs,
  };
}

function runnerRecording(calls: string[], failFor: Set<string> = new Set()): ReconciliationRunner {
  return {
    execute: async (tenantID: string) => {
      calls.push(tenantID);
      if (failFor.has(tenantID)) {
        throw new Error(`sweep failed for ${tenantID}`);
      }
    },
  };
}

describe("ReconciliationScheduler — start/stop wiring", () => {
  it("start() registers exactly one scheduled tick at the configured interval; stop() cancels it", () => {
    const { scheduleTick, cancelCalls, capturedIntervalMs } = fakeScheduleTick();
    const scheduler = new ReconciliationScheduler({
      intervalMs: 7 * 24 * 60 * 60 * 1000,
      tenantIds: ["t1"],
      runSweep: runnerRecording([]),
      scheduleTick,
    });

    scheduler.start();
    expect(capturedIntervalMs()).toBe(7 * 24 * 60 * 60 * 1000);
    expect(cancelCalls()).toBe(0);

    scheduler.stop();
    expect(cancelCalls()).toBe(1);
  });

  it("stop() before start() is a safe no-op — never calls a null handle's cancel", () => {
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["t1"],
      runSweep: runnerRecording([]),
    });

    expect(() => scheduler.stop()).not.toThrow();
  });

  it("start() is idempotent — calling it twice registers only one tick", () => {
    let scheduleTickCalls = 0;
    const scheduleTick: ScheduleReconciliationTick = () => {
      scheduleTickCalls += 1;
      return { cancel: () => {} };
    };
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: [],
      runSweep: runnerRecording([]),
      scheduleTick,
    });

    scheduler.start();
    scheduler.start();

    expect(scheduleTickCalls).toBe(1);
  });

  it("a fired tick actually invokes ReconciliationSweep for every configured tenant, end to end through start()", async () => {
    const { scheduleTick, fireTick } = fakeScheduleTick();
    const calls: string[] = [];
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-a", "tenant-b"],
      runSweep: runnerRecording(calls),
      scheduleTick,
    });

    scheduler.start();
    fireTick();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toEqual(["tenant-a", "tenant-b"]);
  });
});

describe("ReconciliationScheduler.tick — per-tenant sequencing and error containment", () => {
  it("runs every configured tenant sequentially, in order", async () => {
    const calls: string[] = [];
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-a", "tenant-b", "tenant-c"],
      runSweep: runnerRecording(calls),
    });

    await scheduler.tick();

    expect(calls).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
  });

  it("one tenant's failure does not prevent the rest of the tick's tenants from running", async () => {
    const calls: string[] = [];
    const observedErrors: Array<{ tenantID: string; error: unknown }> = [];
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-a", "tenant-b", "tenant-c"],
      runSweep: runnerRecording(calls, new Set(["tenant-b"])),
      onTenantError: (tenantID, error) => observedErrors.push({ tenantID, error }),
    });

    await scheduler.tick();

    expect(calls).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
    expect(observedErrors).toHaveLength(1);
    expect(observedErrors[0]!.tenantID).toBe("tenant-b");
  });

  it("a tenant failure with no onTenantError callback configured does not throw", async () => {
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-a"],
      runSweep: runnerRecording([], new Set(["tenant-a"])),
      // onTenantError deliberately omitted — must not throw calling it as undefined.
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
  });

  it("skips a tick if the previous one is still in flight, rather than running them concurrently", async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    let completedRuns = 0;
    let resolveFirst: (() => void) | undefined;
    const firstRunBlocked = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-a"],
      runSweep: {
        execute: async () => {
          concurrentRuns += 1;
          maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
          if (completedRuns === 0) {
            await firstRunBlocked;
          }
          concurrentRuns -= 1;
          completedRuns += 1;
        },
      },
    });

    const firstTick = scheduler.tick();
    await scheduler.tick(); // triggered while the first tick is still in flight -> must be a no-op

    resolveFirst?.();
    await firstTick;

    expect(maxConcurrentRuns).toBe(1);
    expect(completedRuns).toBe(1);
  });

  it("a tick that errors clears the in-flight flag so the next tick can still run", async () => {
    let attempt = 0;
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-a"],
      runSweep: {
        execute: async () => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error("first attempt fails");
          }
        },
      },
      onTenantError: () => {},
    });

    await scheduler.tick();
    await scheduler.tick();

    expect(attempt).toBe(2);
  });

  it("with zero configured tenants, a tick completes as a no-op", async () => {
    const calls: string[] = [];
    const scheduler = new ReconciliationScheduler({
      intervalMs: 1000,
      tenantIds: [],
      runSweep: runnerRecording(calls),
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("nodeReconciliationIntervalTick — the real setInterval/clearInterval adapter", () => {
  // The only production implementation of `ScheduleReconciliationTick`,
  // wired at the composition root. Uses vitest's fake timers so the real
  // timer APIs are exercised deterministically, with no wall-clock sleeps
  // (rule-testing rule 6).
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires the callback on each elapsed interval via the real setInterval", () => {
    let calls = 0;
    nodeReconciliationIntervalTick(() => {
      calls += 1;
    }, 1000);

    expect(calls).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(2);
  });

  it("cancel() stops further firing via the real clearInterval", () => {
    let calls = 0;
    const handle = nodeReconciliationIntervalTick(() => {
      calls += 1;
    }, 1000);

    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);

    handle.cancel();
    vi.advanceTimersByTime(5000);
    expect(calls).toBe(1);
  });
});
