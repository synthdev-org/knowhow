// The MVP interval-loop scheduler driver (docs/plans/plan-phase-3.md
// "Scheduler as a swappable adapter" — "`RunDueSyncs` ... is driven by the
// `adapters/scheduler/` interval loop. Swapping to a real scheduler later
// changes only the adapter, never `RunDueSyncs` (rule 5)").
//
// This class contains NO due/not-due business logic of its own — that logic
// belongs entirely to `RunDueSyncs` (a later `connectors/runtime/app` use
// case, not yet built at this stage — see this file's module doc and the
// package README-equivalent note in the handoff report). `RunDueSyncs` is
// injected here as a plain callback (`runDueSyncs: () => Promise<void>`),
// architecture rule 5/3's "wire at the edge, depend on the narrow shape you
// actually need" applied to a use case that doesn't exist as a concrete type
// yet in this codebase slice.
//
// JUDGMENT CALL (this stage's brief: "design the clock as a small
// port/interface ... plus a way to trigger a 'tick' deterministically in
// tests, such as an injectable interval function rather than a bare
// `setInterval`"): rather than wrapping the real `setInterval` and having
// tests fake timers globally (vitest's fake timers still model a queue that
// must be manually advanced, which is fine, but couples every test to global
// timer mocking), this class takes its own tick-scheduling function
// (`ScheduleTick`) as a constructor dependency, defaulting to a real
// `setInterval`-based implementation in production. Tests inject a fake
// `ScheduleTick` that hands them the raw callback to invoke directly and
// synchronously, whenever they choose — so "simulated time advances
// deterministically" (the plan's own phrase) with zero real timers and zero
// sleeps anywhere in the test file, satisfying rule-testing rule 6 by
// construction rather than by fake-timer convention.

import { SYSTEM_CLOCK, type Clock } from "./clock.js";

export interface ScheduledTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to cancel
 *  it. Production default is `nodeIntervalTick` (below); tests inject their
 *  own to control exactly when `callback` fires. */
export type ScheduleTick = (callback: () => void, intervalMs: number) => ScheduledTick;

/** The real, production `ScheduleTick` — a thin wrapper over
 *  `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeIntervalTick: ScheduleTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => {
      clearInterval(handle);
    },
  };
};

export interface IntervalSchedulerOptions {
  /** How often to attempt a tick. */
  readonly intervalMs: number;
  /** The scheduler's autonomous tick target — `RunDueSyncs`'s eventual public
   *  shape, injected as a callback (see this file's module doc). */
  readonly runDueSyncs: () => Promise<void>;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   *  Defaults to `nodeIntervalTick` in production. */
  readonly scheduleTick?: ScheduleTick;
  /** `RunDueSyncs` itself must already handle its own per-container/per-
   *  source errors (retry/backoff/quarantine — plan-phase-3.md kernel
   *  responsibility #5); this hook exists only so a `runDueSyncs` rejection
   *  the scheduler's own call site didn't anticipate never crashes the
   *  process or silently vanishes. */
  readonly onTickError?: (error: unknown) => void;
  /** Injected so the tick-duration observability check below (see `tick()`)
   *  is deterministically testable (rule-testing rule 6) instead of racing
   *  real wall-clock time; defaults to `SYSTEM_CLOCK` in production. */
  readonly clock?: Clock;
}

/**
 * Drives `runDueSyncs()` on a fixed interval. Contains no scheduling
 * business logic (see module doc) — its only job is: start, stop, tick once
 * per elapsed interval, never overlap two concurrent ticks, never let a
 * rejected tick go unnoticed.
 */
export class IntervalScheduler {
  private handle: ScheduledTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: IntervalSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeIntervalTick;
    this.handle = scheduleTick(() => {
      void this.tick();
    }, this.options.intervalMs);
  }

  /** Idempotent — calling `stop()` while already stopped is a no-op. */
  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /**
   * Runs one tick now, exposed directly (not only via the injected
   * `scheduleTick`) so tests can await a tick's completion deterministically
   * instead of racing the fire-and-forget `void this.tick()` inside
   * `start()`'s callback.
   *
   * Serialization: if a tick is already in flight when another is
   * triggered, the new one is skipped rather than queued or run
   * concurrently — `RunDueSyncs` itself may take longer than `intervalMs`
   * (a slow sweep, e.g.), and overlapping invocations would violate
   * plan-phase-3.md's "at most one sync runs per (tenant, connector_instance,
   * container) at a time" at the scheduler's own dispatch level, not just
   * within `RunDueSyncs`.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    const clock = this.options.clock ?? SYSTEM_CLOCK;
    const startedAt = clock.now();
    try {
      await this.options.runDueSyncs();
    } catch (error) {
      this.options.onTickError?.(error);
    } finally {
      // A tick this long means `tickInFlight` held every OTHER scheduled
      // tick off for at least one full interval — exactly the still-open
      // risk `RunDueSyncs`'s own doc comment names ("a single still-running
      // long sync still holds the scheduler's tickInFlight guard open for
      // its entire duration"), and the same shape as the dogfood incident
      // (a container stalled for 20+ minutes with no signal until someone
      // went looking). Warn only past the threshold, not on every tick — a
      // normal-duration tick logging every cycle would be pure noise.
      const durationMs = clock.now().getTime() - startedAt.getTime();
      if (durationMs > this.options.intervalMs) {
        console.warn("connectors/runtime: tick ran longer than its own interval — later ticks were skipped while this one was still in flight", {
          durationMs,
          intervalMs: this.options.intervalMs,
        });
      }
      this.tickInFlight = false;
    }
  }
}
