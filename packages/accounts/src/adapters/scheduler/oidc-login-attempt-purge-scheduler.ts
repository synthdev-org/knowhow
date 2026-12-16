// accounts/'s OWN interval-loop driver for the `oidc_login_attempt` purge
// sweep (docs/plans/plan-sso-delivery.md Phase 4 — closes the
// resource-exhaustion vector a fully unauthenticated `POST /sso/start` for
// any tenant with SSO configured would otherwise open, see the plan's
// Security review). Structurally similar to
// packages/connectors/runtime/src/adapters/scheduler/interval-scheduler.ts's
// single-callback + `onTickError` shape (this table's purge is one
// cross-tenant sweep, not a per-tenant loop, so the closer template is
// `IntervalScheduler`, not `ReconciliationScheduler`/
// `CommunityDetectionScheduler`'s per-tenant-list shape) — but this is a
// SEPARATE, hand-rolled implementation, NOT an import of that class.
// Verified against this repo's own precedent before writing this file:
// packages/reconciliation/src/adapters/scheduler/reconciliation-scheduler.ts's
// own header comment states its scheduler is "a SEPARATE hand-rolled
// implementation, NOT a shared/generic scheduler reused across modules —
// deliberately, per architecture rule 5/6," and
// packages/indexing/src/adapters/scheduler/community-detection-scheduler.ts
// states the identical thing for its own sibling. `accounts/` hand-rolls its
// own copy for exactly the same reason: a module must never reach back into
// another module's internals (architecture rule 5/7), and importing
// `IntervalScheduler` across the `accounts/` <-> `connectors/runtime`
// boundary would do exactly that.
//
// Contains NO purge business logic of its own — that's
// `OidcLoginAttemptRepository.deleteExpired`. This class's only job: start,
// stop, tick once per elapsed interval, never overlap two concurrent ticks,
// never let a rejected tick go unnoticed (the `onTickError` hook).

export interface ScheduledOidcLoginAttemptPurgeTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to
 *  cancel it. Production default is `nodeOidcLoginAttemptPurgeIntervalTick`
 *  (below); tests inject their own to control exactly when `callback`
 *  fires. */
export type ScheduleOidcLoginAttemptPurgeTick = (callback: () => void, intervalMs: number) => ScheduledOidcLoginAttemptPurgeTick;

/** The real, production `ScheduleOidcLoginAttemptPurgeTick` — a thin wrapper
 *  over `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeOidcLoginAttemptPurgeIntervalTick: ScheduleOidcLoginAttemptPurgeTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => clearInterval(handle),
  };
};

export interface OidcLoginAttemptPurger {
  /** Deletes every row past its `expires_at`; returns the count deleted. */
  deleteExpired(now: string): Promise<number>;
}

export interface OidcLoginAttemptPurgeSchedulerOptions {
  /** How often to attempt a tick. */
  readonly intervalMs: number;
  readonly repository: OidcLoginAttemptPurger;
  /** Injected clock (rule-testing rule 6 — no non-deterministic values
   *  reachable from a unit test). Defaults to `() => new Date()`. */
  readonly now?: () => Date;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   *  Defaults to `nodeOidcLoginAttemptPurgeIntervalTick` in production. */
  readonly scheduleTick?: ScheduleOidcLoginAttemptPurgeTick;
  /** A failing tick (e.g. a DB error) must be visible on every retry rather
   *  than silently repeating forever with zero signal — the sweep itself
   *  must not become a silent single point of failure for the mitigation it
   *  exists to provide. */
  readonly onTickError?: (error: unknown) => void;
  /** Per-run visibility into purge volume (an unexpectedly high count is
   *  itself worth investigating — a resource-exhaustion attempt against
   *  `POST /sso/start`, see Security review). Defaults to `console.info`. */
  readonly onTickComplete?: (deletedCount: number) => void;
}

/**
 * Drives `OidcLoginAttemptRepository.deleteExpired(now)` on a fixed
 * interval. No purge business logic of its own (see module doc) — start,
 * stop, tick once per elapsed interval, never overlap two concurrent ticks,
 * never let a rejected tick go unnoticed.
 */
export class OidcLoginAttemptPurgeScheduler {
  private handle: ScheduledOidcLoginAttemptPurgeTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: OidcLoginAttemptPurgeSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeOidcLoginAttemptPurgeIntervalTick;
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
   * concurrently — a skipped tick costs nothing but a few extra minutes of
   * an already-bounded table's steady-state size, never correctness.
   */
  async tick(): Promise<void> {
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    try {
      const now = (this.options.now ?? (() => new Date()))().toISOString();
      const deletedCount = await this.options.repository.deleteExpired(now);
      if (this.options.onTickComplete) {
        this.options.onTickComplete(deletedCount);
      } else if (deletedCount > 0) {
        // eslint-disable-next-line no-console
        console.info("accounts: purged expired oidc_login_attempt rows", { deletedCount });
      }
    } catch (error) {
      this.options.onTickError?.(error);
    } finally {
      this.tickInFlight = false;
    }
  }
}
