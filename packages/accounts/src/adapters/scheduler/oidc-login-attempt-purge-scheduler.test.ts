// Unit tests for `OidcLoginAttemptPurgeScheduler` (rule-testing rule 4/6 —
// no real timers/sleeps; a fake `scheduleTick`/`repository` throughout).
// Mirrors packages/connectors/runtime/src/adapters/scheduler/interval-scheduler.test.ts's
// own shape/classification note (fully injected fakes -> unit tests, not
// integration, regardless of how thoroughly the real class is exercised).
// The `nodeOidcLoginAttemptPurgeIntervalTick` block exercises the one real
// `setInterval`/`clearInterval` wrapper this file has, via vitest's fake
// timers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OidcLoginAttemptPurgeScheduler,
  nodeOidcLoginAttemptPurgeIntervalTick,
  type OidcLoginAttemptPurger,
  type ScheduledOidcLoginAttemptPurgeTick,
  type ScheduleOidcLoginAttemptPurgeTick,
} from "./oidc-login-attempt-purge-scheduler.js";

function fakeScheduleTick(): {
  scheduleTick: ScheduleOidcLoginAttemptPurgeTick;
  fireTick: () => void;
  cancelCalls: () => number;
  capturedIntervalMs: () => number | null;
} {
  let callback: (() => void) | null = null;
  let cancelCalls = 0;
  let capturedIntervalMs: number | null = null;

  const scheduleTick: ScheduleOidcLoginAttemptPurgeTick = (cb, intervalMs) => {
    callback = cb;
    capturedIntervalMs = intervalMs;
    const handle: ScheduledOidcLoginAttemptPurgeTick = { cancel: () => (cancelCalls += 1) };
    return handle;
  };

  return { scheduleTick, fireTick: () => callback?.(), cancelCalls: () => cancelCalls, capturedIntervalMs: () => capturedIntervalMs };
}

function fakeRepository(behavior: number | ((now: string) => Promise<number>)): OidcLoginAttemptPurger & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    deleteExpired: async (now: string) => {
      calls.push(now);
      return typeof behavior === "function" ? behavior(now) : behavior;
    },
  };
}

describe("OidcLoginAttemptPurgeScheduler — start/stop wiring", () => {
  it("start() registers exactly one scheduled tick at the configured interval; stop() cancels it", () => {
    const { scheduleTick, cancelCalls, capturedIntervalMs } = fakeScheduleTick();
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 5 * 60 * 1000,
      repository: fakeRepository(0),
      scheduleTick,
    });

    scheduler.start();
    expect(capturedIntervalMs()).toBe(5 * 60 * 1000);
    expect(cancelCalls()).toBe(0);

    scheduler.stop();
    expect(cancelCalls()).toBe(1);
  });

  it("stop() before start() is a no-op — does not throw when there is no handle to cancel", () => {
    const { scheduleTick, cancelCalls } = fakeScheduleTick();
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(0),
      scheduleTick,
    });

    expect(() => scheduler.stop()).not.toThrow();
    expect(cancelCalls()).toBe(0);
  });

  it("start() is idempotent — calling it twice registers only one tick", () => {
    let scheduleTickCalls = 0;
    const scheduleTick: ScheduleOidcLoginAttemptPurgeTick = () => {
      scheduleTickCalls += 1;
      return { cancel: () => {} };
    };
    const scheduler = new OidcLoginAttemptPurgeScheduler({ intervalMs: 1000, repository: fakeRepository(0), scheduleTick });

    scheduler.start();
    scheduler.start();

    expect(scheduleTickCalls).toBe(1);
  });
});

describe("OidcLoginAttemptPurgeScheduler.tick", () => {
  it("start()'s registered callback drives a real tick — firing the scheduled tick calls repository.deleteExpired", () => {
    const { scheduleTick, fireTick } = fakeScheduleTick();
    const repository = fakeRepository(0);
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository,
      scheduleTick,
    });

    scheduler.start();
    fireTick();

    expect(repository.calls.length).toBe(1);
  });

  it("deletes rows past expires_at — one tick calls repository.deleteExpired(now) exactly once", async () => {
    const repository = fakeRepository(3);
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository,
      now: () => new Date("2026-08-10T00:00:00.000Z"),
    });

    await scheduler.tick();

    expect(repository.calls).toEqual(["2026-08-10T00:00:00.000Z"]);
  });

  it("reports the deleted count via onTickComplete", async () => {
    const onTickComplete = vi.fn();
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(7),
      onTickComplete,
    });

    await scheduler.tick();

    expect(onTickComplete).toHaveBeenCalledWith(7);
  });

  it("skips a tick if the previous one is still in flight, rather than running them concurrently", async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    let completedRuns = 0;
    let resolveFirst: (() => void) | undefined;
    const firstRunBlocked = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(async () => {
        concurrentRuns += 1;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
        if (completedRuns === 0) {
          await firstRunBlocked;
        }
        concurrentRuns -= 1;
        completedRuns += 1;
        return 0;
      }),
    });

    const firstTick = scheduler.tick();
    await scheduler.tick();

    resolveFirst?.();
    await firstTick;

    expect(maxConcurrentRuns).toBe(1);
    expect(completedRuns).toBe(1);
  });

  it("a tick whose deletion throws is caught/logged via onTickError, rather than killing the loop or leaving tickInFlight stuck", async () => {
    const tickError = new Error("connection terminated");
    const observedErrors: unknown[] = [];
    let attempt = 0;
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(async () => {
        attempt += 1;
        if (attempt === 1) {
          throw tickError;
        }
        return 0;
      }),
      onTickError: (error) => observedErrors.push(error),
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(observedErrors).toEqual([tickError]);

    // The in-flight flag was cleared despite the failure — the NEXT tick
    // still runs (the purge sweep must not become a silent single point of
    // failure for the mitigation it exists to provide).
    await scheduler.tick();
    expect(attempt).toBe(2);
  });

  it("a tick whose deletion throws resolves (does not reject) when no onTickError is configured", async () => {
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(async () => {
        throw new Error("connection terminated");
      }),
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
  });
});

describe("OidcLoginAttemptPurgeScheduler.tick — default console.info logging (no onTickComplete configured)", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
  });

  it("logs the purged count via console.info when rows were deleted", async () => {
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(3),
    });

    await scheduler.tick();

    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith("accounts: purged expired oidc_login_attempt rows", { deletedCount: 3 });
  });

  it("does not log via console.info when zero rows were deleted", async () => {
    const scheduler = new OidcLoginAttemptPurgeScheduler({
      intervalMs: 1000,
      repository: fakeRepository(0),
    });

    await scheduler.tick();

    expect(infoSpy).not.toHaveBeenCalled();
  });
});

describe("nodeOidcLoginAttemptPurgeIntervalTick — the real setInterval/clearInterval adapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires the callback on each elapsed interval via the real setInterval", () => {
    let calls = 0;
    nodeOidcLoginAttemptPurgeIntervalTick(() => (calls += 1), 1000);

    expect(calls).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(2);
  });

  it("cancel() stops further firing via the real clearInterval", () => {
    let calls = 0;
    const handle = nodeOidcLoginAttemptPurgeIntervalTick(() => (calls += 1), 1000);

    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);

    handle.cancel();
    vi.advanceTimersByTime(5000);
    expect(calls).toBe(1);
  });
});
