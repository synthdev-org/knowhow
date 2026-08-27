// Unit tests for `ConfluenceExportScheduler` (docs/plans/plan-complete-
// wiki.md Phase 6). Mirrors community-detection-scheduler.test.ts's
// classification/structure exactly (rule-testing rule 7 — nothing real is
// involved when a fake `scheduleTick`/`listActiveTenantIds`/
// `RunConfluenceExportPort` is injected, so this is a unit suite) and rule 6
// (no sleep-based waits — every scenario below drives ticks
// deterministically). Cases named in the plan's own "Tests" subsection: tick
// increments the heartbeat counter regardless of whether any tenant is
// active; tick triggers a run per active tenant; one tenant's failure
// doesn't block another's run; intra-tick tenant iteration is sequential;
// an `already_running` outcome for one tenant is treated as a normal,
// non-error outcome.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ConfluenceExportScheduler,
  nodeConfluenceExportIntervalTick,
  type RunConfluenceExportPort,
  type ScheduleConfluenceExportTick,
  type ScheduledConfluenceExportTick,
} from "./confluence-export-scheduler.js";

function fakeScheduleTick(): {
  scheduleTick: ScheduleConfluenceExportTick;
  fireTick: () => void;
  cancelCalls: () => number;
  capturedIntervalMs: () => number | null;
} {
  let callback: (() => void) | null = null;
  let cancelCalls = 0;
  let capturedIntervalMs: number | null = null;

  const scheduleTick: ScheduleConfluenceExportTick = (cb, intervalMs) => {
    callback = cb;
    capturedIntervalMs = intervalMs;
    const handle: ScheduledConfluenceExportTick = {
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

function runnerRecording(
  calls: string[],
  outcomes: Record<string, "completed" | "run_failed" | "already_running"> = {},
  failFor: Set<string> = new Set(),
): RunConfluenceExportPort {
  return {
    execute: async ({ tenantId }: { tenantId: string }) => {
      calls.push(tenantId);
      if (failFor.has(tenantId)) {
        throw new Error(`export failed for ${tenantId}`);
      }
      return { outcome: outcomes[tenantId] ?? "completed" };
    },
  };
}

describe("ConfluenceExportScheduler — start/stop wiring", () => {
  it("start() registers exactly one scheduled tick at the configured interval; stop() cancels it", () => {
    const { scheduleTick, cancelCalls, capturedIntervalMs } = fakeScheduleTick();
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 7 * 24 * 60 * 60 * 1000,
      listActiveTenantIds: async () => ["t1"],
      runConfluenceExport: runnerRecording([]),
      scheduleTick,
    });

    scheduler.start();
    expect(capturedIntervalMs()).toBe(7 * 24 * 60 * 60 * 1000);
    expect(cancelCalls()).toBe(0);

    scheduler.stop();
    expect(cancelCalls()).toBe(1);
  });

  it("start() is idempotent — calling it twice registers only one tick", () => {
    let scheduleTickCalls = 0;
    const scheduleTick: ScheduleConfluenceExportTick = () => {
      scheduleTickCalls += 1;
      return { cancel: () => {} };
    };
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => [],
      runConfluenceExport: runnerRecording([]),
      scheduleTick,
    });

    scheduler.start();
    scheduler.start();

    expect(scheduleTickCalls).toBe(1);
  });

  it("a fired tick actually invokes RunConfluenceExport for every active tenant, end to end through start()", async () => {
    const { scheduleTick, fireTick } = fakeScheduleTick();
    const calls: string[] = [];
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => ["tenant-a", "tenant-b"],
      runConfluenceExport: runnerRecording(calls),
      scheduleTick,
    });

    scheduler.start();
    fireTick();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toEqual(["tenant-a", "tenant-b"]);
  });
});

describe("ConfluenceExportScheduler.tick — heartbeat", () => {
  it("increments the heartbeat counter even when zero tenants are active", async () => {
    let ticks = 0;
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => [],
      runConfluenceExport: runnerRecording([]),
      onTick: () => {
        ticks += 1;
      },
    });

    await scheduler.tick();

    expect(ticks).toBe(1);
  });

  it("increments the heartbeat counter even on a tick skipped for already being in flight", async () => {
    let ticks = 0;
    let resolveFirst: (() => void) | undefined;
    const firstRunBlocked = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => {
        await firstRunBlocked;
        return [];
      },
      runConfluenceExport: runnerRecording([]),
      onTick: () => {
        ticks += 1;
      },
    });

    const firstTick = scheduler.tick();
    const secondTick = scheduler.tick(); // triggered while the first tick is still in flight
    resolveFirst?.();
    await firstTick;
    await secondTick;

    expect(ticks).toBe(2);
  });
});

describe("ConfluenceExportScheduler.tick — per-tenant sequencing and error containment", () => {
  it("runs every active tenant sequentially, in order", async () => {
    const calls: string[] = [];
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => ["tenant-a", "tenant-b", "tenant-c"],
      runConfluenceExport: runnerRecording(calls),
    });

    await scheduler.tick();

    expect(calls).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
  });

  it("one tenant's failure does not prevent the rest of the tick's tenants from running", async () => {
    const calls: string[] = [];
    const observedErrors: Array<{ tenantID: string; error: unknown }> = [];
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => ["tenant-a", "tenant-b", "tenant-c"],
      runConfluenceExport: runnerRecording(calls, {}, new Set(["tenant-b"])),
      onTenantError: (tenantID, error) => observedErrors.push({ tenantID, error }),
    });

    await scheduler.tick();

    expect(calls).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
    expect(observedErrors).toHaveLength(1);
    expect(observedErrors[0]!.tenantID).toBe("tenant-b");
  });

  it("treats an already_running outcome for one tenant as a normal, non-error outcome — not retried, not reported as a failure", async () => {
    const calls: string[] = [];
    const observedErrors: Array<{ tenantID: string; error: unknown }> = [];
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => ["tenant-a", "tenant-b"],
      runConfluenceExport: runnerRecording(calls, { "tenant-a": "already_running" }),
      onTenantError: (tenantID, error) => observedErrors.push({ tenantID, error }),
    });

    await scheduler.tick();

    expect(calls).toEqual(["tenant-a", "tenant-b"]); // tenant-a called exactly once — no retry within the tick
    expect(observedErrors).toHaveLength(0);
  });

  it("a listActiveTenantIds rejection is contained — reported via onTenantError with the sentinel id, clears the in-flight flag for the next tick", async () => {
    const observedErrors: Array<{ tenantID: string; error: unknown }> = [];
    let attempt = 0;
    const calls: string[] = [];
    const listActiveTenantIds = async (): Promise<readonly string[]> => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("listing failed");
      }
      return ["tenant-a"];
    };
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds,
      runConfluenceExport: runnerRecording(calls),
      onTenantError: (tenantID, error) => observedErrors.push({ tenantID, error }),
    });

    await scheduler.tick(); // attempt 1 — listing rejects
    expect(observedErrors).toHaveLength(1);
    expect(observedErrors[0]!.tenantID).toBe("*");
    expect(calls).toEqual([]);

    await scheduler.tick(); // attempt 2 — listing resolves, in-flight flag was cleared after attempt 1
    expect(calls).toEqual(["tenant-a"]);
  });

  it("skips a tick if the previous one is still in flight, rather than running them concurrently", async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    let completedRuns = 0;
    let resolveFirst: (() => void) | undefined;
    const firstRunBlocked = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => ["tenant-a"],
      runConfluenceExport: {
        execute: async () => {
          concurrentRuns += 1;
          maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
          if (completedRuns === 0) {
            await firstRunBlocked;
          }
          concurrentRuns -= 1;
          completedRuns += 1;
          return { outcome: "completed" };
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
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => ["tenant-a"],
      runConfluenceExport: {
        execute: async () => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error("first attempt fails");
          }
          return { outcome: "completed" };
        },
      },
      onTenantError: () => {},
    });

    await scheduler.tick();
    await scheduler.tick();

    expect(attempt).toBe(2);
  });

  it("with zero active tenants, a tick completes as a no-op", async () => {
    const calls: string[] = [];
    const scheduler = new ConfluenceExportScheduler({
      intervalMs: 1000,
      listActiveTenantIds: async () => [],
      runConfluenceExport: runnerRecording(calls),
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("nodeConfluenceExportIntervalTick — the real setInterval/clearInterval adapter", () => {
  // The only production implementation of `ScheduleConfluenceExportTick`,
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
    nodeConfluenceExportIntervalTick(() => {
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
    const handle = nodeConfluenceExportIntervalTick(() => {
      calls += 1;
    }, 1000);

    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);

    handle.cancel();
    vi.advanceTimersByTime(5000);
    expect(calls).toBe(1);
  });
});
