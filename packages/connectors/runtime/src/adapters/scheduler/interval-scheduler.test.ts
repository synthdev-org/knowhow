// Unit tests for `IntervalScheduler` (docs/plans/plan-phase-3.md "Scheduler
// as a swappable adapter") plus the real `nodeIntervalTick` production
// implementation.
//
// Classification (rule-testing.md rule 7 — "Integration tests must use real
// dependencies (real DB/broker via container, not a mock)... If nothing real
// is involved, it's a unit test, not integration."): the suites below that
// construct `IntervalScheduler` with an injected fake `scheduleTick` and a
// fake `Clock` exercise nothing real — no real timer, no real I/O — so they
// are unit tests of `IntervalScheduler`'s tick/serialization/error-
// containment logic, not integration tests, regardless of how thoroughly
// they exercise the real `IntervalScheduler` class itself. (An earlier
// revision of this file was named `*.integration.test.ts` and argued the
// opposite; that classification didn't survive rule 7's literal text and has
// been corrected here rather than deferred.)
//
// The `nodeIntervalTick` describe block below is the one place in this file
// that *does* exercise something real: the actual `setInterval`/
// `clearInterval` wrapper that is wired at the composition root. It uses
// vitest's fake timers (`vi.useFakeTimers()` / `vi.advanceTimersByTime()`) —
// per rule-testing rule 6 ("no sleep-based waits... use deterministic
// synchronization") — while still driving the real timer APIs underneath,
// so it stays a fast, deterministic unit test rather than becoming a
// wall-clock-sleeping integration test.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Clock } from "./clock.js";
import {
  IntervalScheduler,
  nodeIntervalTick,
  type ScheduledTick,
  type ScheduleTick,
} from "./interval-scheduler.js";

/** A fully manual `ScheduleTick` — captures the callback and interval instead
 *  of ever registering a real timer; the test fires ticks itself, whenever
 *  it chooses, so "simulated time advances deterministically" with zero real
 *  sleeps anywhere in this file. */
function fakeScheduleTick(): {
  scheduleTick: ScheduleTick;
  fireTick: () => void;
  cancelCalls: () => number;
  capturedIntervalMs: () => number | null;
} {
  let callback: (() => void) | null = null;
  let cancelCalls = 0;
  let capturedIntervalMs: number | null = null;

  const scheduleTick: ScheduleTick = (cb, intervalMs) => {
    callback = cb;
    capturedIntervalMs = intervalMs;
    const handle: ScheduledTick = {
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

/** A fully controllable fake clock — no real Date.now() drift. */
function fakeClock(initial: Date): Clock & { advanceTo(next: Date): void } {
  let current = initial;
  return {
    now: () => current,
    advanceTo(next: Date) {
      current = next;
    },
  };
}

describe("IntervalScheduler — start/stop wiring", () => {
  it("start() registers exactly one scheduled tick at the configured interval; stop() cancels it", () => {
    const { scheduleTick, cancelCalls, capturedIntervalMs } = fakeScheduleTick();
    const scheduler = new IntervalScheduler({
      intervalMs: 15 * 60 * 1000,
      runDueSyncs: async () => {},
      scheduleTick,
    });

    scheduler.start();
    expect(capturedIntervalMs()).toBe(15 * 60 * 1000);
    expect(cancelCalls()).toBe(0);

    scheduler.stop();
    expect(cancelCalls()).toBe(1);
  });

  it("start() is idempotent — calling it twice registers only one tick", () => {
    let scheduleTickCalls = 0;
    const scheduleTick: ScheduleTick = (_cb, _intervalMs) => {
      scheduleTickCalls += 1;
      return { cancel: () => {} };
    };
    const scheduler = new IntervalScheduler({ intervalMs: 1000, runDueSyncs: async () => {}, scheduleTick });

    scheduler.start();
    scheduler.start();

    expect(scheduleTickCalls).toBe(1);
  });

  it("a fired tick actually invokes the injected runDueSyncs, end to end through start()", async () => {
    const { scheduleTick, fireTick } = fakeScheduleTick();
    let calls = 0;
    const scheduler = new IntervalScheduler({
      intervalMs: 1000,
      runDueSyncs: async () => {
        calls += 1;
      },
      scheduleTick,
    });

    scheduler.start();
    fireTick();
    // start()'s callback fires the tick fire-and-forget (`void this.tick()`);
    // flushing the microtask queue (no real timer, no sleep) is enough to
    // observe its single synchronous-then-resolved completion.
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toBe(1);
  });
});

describe("IntervalScheduler.tick — serialization and error containment", () => {
  it("skips a tick if the previous one is still in flight, rather than running them concurrently", async () => {
    let concurrentRuns = 0;
    let maxConcurrentRuns = 0;
    let completedRuns = 0;
    let resolveFirst: (() => void) | undefined;
    const firstRunBlocked = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const scheduler = new IntervalScheduler({
      intervalMs: 1000,
      runDueSyncs: async () => {
        concurrentRuns += 1;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentRuns);
        if (completedRuns === 0) {
          await firstRunBlocked;
        }
        concurrentRuns -= 1;
        completedRuns += 1;
      },
    });

    const firstTick = scheduler.tick();
    // Triggered while the first tick is still in flight — must be a no-op,
    // not a second concurrent invocation.
    await scheduler.tick();

    resolveFirst?.();
    await firstTick;

    expect(maxConcurrentRuns).toBe(1);
    expect(completedRuns).toBe(1);
  });

  it("routes a rejected runDueSyncs to onTickError instead of throwing out of tick()", async () => {
    const tickError = new Error("whole-source sweep exploded");
    const observedErrors: unknown[] = [];
    const scheduler = new IntervalScheduler({
      intervalMs: 1000,
      runDueSyncs: async () => {
        throw tickError;
      },
      onTickError: (error) => observedErrors.push(error),
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(observedErrors).toEqual([tickError]);
  });

  it("a tick that errors clears the in-flight flag so the next tick can still run", async () => {
    let attempt = 0;
    const scheduler = new IntervalScheduler({
      intervalMs: 1000,
      runDueSyncs: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("first attempt fails");
        }
      },
      onTickError: () => {},
    });

    await scheduler.tick();
    await scheduler.tick();

    expect(attempt).toBe(2);
  });
});

describe("IntervalScheduler.tick — long-tick observability", () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  it("warns when a tick runs longer than its own interval — the exact shape of the dogfood stall (RunDueSyncs's doc comment)", async () => {
    const clock = fakeClock(new Date("2026-07-24T00:00:00.000Z"));
    const scheduler = new IntervalScheduler({
      intervalMs: 60_000,
      clock,
      runDueSyncs: async () => {
        // Simulates a run that took 25 minutes — far past the 60s interval.
        clock.advanceTo(new Date("2026-07-24T00:25:00.000Z"));
      },
    });

    await scheduler.tick();

    expect(consoleWarnSpy).toHaveBeenCalledWith(
      "connectors/runtime: tick ran longer than its own interval — later ticks were skipped while this one was still in flight",
      expect.objectContaining({ durationMs: 25 * 60 * 1000, intervalMs: 60_000 }),
    );
  });

  it("does not warn for a tick that completes within its own interval", async () => {
    const clock = fakeClock(new Date("2026-07-24T00:00:00.000Z"));
    const scheduler = new IntervalScheduler({
      intervalMs: 60_000,
      clock,
      runDueSyncs: async () => {
        clock.advanceTo(new Date("2026-07-24T00:00:30.000Z")); // 30s — well under the 60s interval
      },
    });

    await scheduler.tick();

    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it("does not warn when a tick's duration exactly equals its interval — the threshold is strictly-greater-than, not greater-or-equal", async () => {
    const clock = fakeClock(new Date("2026-07-24T00:00:00.000Z"));
    const scheduler = new IntervalScheduler({
      intervalMs: 60_000,
      clock,
      runDueSyncs: async () => {
        clock.advanceTo(new Date("2026-07-24T00:01:00.000Z")); // exactly 60s == intervalMs
      },
    });

    await scheduler.tick();

    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it("still warns for a long tick that ultimately rejects — duration is observable regardless of outcome", async () => {
    const clock = fakeClock(new Date("2026-07-24T00:00:00.000Z"));
    const scheduler = new IntervalScheduler({
      intervalMs: 60_000,
      clock,
      runDueSyncs: async () => {
        clock.advanceTo(new Date("2026-07-24T00:10:00.000Z"));
        throw new Error("boom");
      },
      onTickError: () => {},
    });

    await scheduler.tick();

    expect(consoleWarnSpy).toHaveBeenCalledWith(
      "connectors/runtime: tick ran longer than its own interval — later ticks were skipped while this one was still in flight",
      expect.objectContaining({ durationMs: 10 * 60 * 1000, intervalMs: 60_000 }),
    );
  });
});

describe("IntervalScheduler composed with an injectable Clock — deterministic due/not-due gating", () => {
  // Approximates the shape RunDueSyncs (a later app-layer stage) will take:
  // given the current time and each configured container's next-due
  // timestamp, only due containers are synced. This composes the SAME two
  // injectables (`scheduleTick`, `Clock`) this adapter's real production
  // wiring will use, entirely without real timers or sleeps.
  interface DueContainer {
    readonly key: string;
    readonly nextDueAt: Date;
  }

  function runDueSyncsStub(clock: Clock, containers: DueContainer[], syncedKeys: string[]) {
    return async () => {
      const now = clock.now();
      for (const container of containers) {
        if (container.nextDueAt.getTime() <= now.getTime()) {
          syncedKeys.push(container.key);
        }
      }
    };
  }

  it("triggers a sync for a due container and skips one that is not yet due, as simulated time advances", async () => {
    const clock = fakeClock(new Date("2026-07-24T00:00:00.000Z"));
    const containers: DueContainer[] = [
      { key: "ARCH", nextDueAt: new Date("2026-07-24T00:00:00.000Z") }, // due immediately
      { key: "PRICING", nextDueAt: new Date("2026-07-24T00:15:00.000Z") }, // not due yet
    ];
    const syncedKeys: string[] = [];

    const scheduler = new IntervalScheduler({
      intervalMs: 15 * 60 * 1000,
      runDueSyncs: runDueSyncsStub(clock, containers, syncedKeys),
    });

    // First tick: only ARCH is due.
    await scheduler.tick();
    expect(syncedKeys).toEqual(["ARCH"]);

    // Simulated time advances past PRICING's due timestamp — no real sleep,
    // no real timer, just the fake clock's controllable state.
    clock.advanceTo(new Date("2026-07-24T00:15:00.000Z"));
    await scheduler.tick();
    expect(syncedKeys).toEqual(["ARCH", "ARCH", "PRICING"]);
  });
});

describe("nodeIntervalTick — the real setInterval/clearInterval adapter", () => {
  // The only production implementation of `ScheduleTick`, wired at the
  // composition root (src/index.ts). Every other describe block in this file
  // injects a fake `ScheduleTick` instead, so without this block the real
  // setInterval/clearInterval wrapper would have zero test coverage anywhere
  // in the codebase. Uses vitest's fake timers so the real timer APIs are
  // exercised deterministically, with no wall-clock sleeps (rule-testing
  // rule 6).
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires the callback on each elapsed interval via the real setInterval", () => {
    let calls = 0;
    nodeIntervalTick(() => {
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
    const handle = nodeIntervalTick(() => {
      calls += 1;
    }, 1000);

    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);

    handle.cancel();
    vi.advanceTimersByTime(5000);
    expect(calls).toBe(1);
  });
});
