// Interval driver for the protective ReconcileProfiles sweep (plan A6): copies the standalone-module shape of
// reconciliation/'s scheduler (in-flight tick guard, a failure never escapes, injected timer for tests) rather than importing
// a sibling's adapter, which architecture rules 5/6 forbid. It runs whether or not CONVENTIONS_ENABLED is on: generation
// stops with the flag, protection does not. Phase 4's generation scheduler is a separate class.

export interface ScheduledTick {
  cancel(): void;
}
export type ScheduleTick = (callback: () => void, intervalMs: number) => ScheduledTick;

export const nodeIntervalTick: ScheduleTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  handle.unref?.(); // never keep the process alive for a background sweep
  return { cancel: () => clearInterval(handle) };
};

export interface ReconcileSchedulerOptions {
  intervalMs: number;
  /** One whole tick (the reconcile plus its health gauges). */
  run: () => Promise<unknown>;
  onTickSucceeded?: (at: Date) => void;
  onTickFailed?: (error: unknown) => void;
  scheduleTick?: ScheduleTick;
  now?: () => Date;
}

export class ReconcileScheduler {
  private handle: ScheduledTick | null = null;
  private inFlight = false;

  constructor(private readonly options: ReconcileSchedulerOptions) {}

  start(): void {
    if (this.handle !== null) return;
    this.handle = (this.options.scheduleTick ?? nodeIntervalTick)(() => void this.tick(), this.options.intervalMs);
  }

  stop(): void {
    this.handle?.cancel();
    this.handle = null;
  }

  /** Exposed so a test (and the first run at startup) can drive one tick directly. */
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      await this.options.run();
      this.options.onTickSucceeded?.((this.options.now ?? (() => new Date()))());
    } catch (error) {
      this.options.onTickFailed?.(error);
    } finally {
      this.inFlight = false;
    }
  }
}
