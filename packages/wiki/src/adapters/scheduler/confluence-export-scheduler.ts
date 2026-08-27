// wiki/'s OWN interval-loop driver for the Confluence export batch job
// (docs/plans/plan-complete-wiki.md Phase 6 — "own loop, own config
// namespace, wired at the composition root, no shared scheduler"; mirrors
// packages/indexing/src/adapters/scheduler/community-detection-scheduler.ts's
// shape exactly: its own `ScheduleTick` type, injectable, `setInterval`
// -backed default, per that file's own header comment on why each module
// hand-rolls its own scheduler rather than sharing one (architecture rule 5 —
// a module must never reach back into another module's internals for this;
// the explicit no-shared-scheduler decision keeps each batch loop
// independently extractable). Also mirrors that file's own local
// `CommunityDetector`-interface convention: this file declares its own local
// `RunConfluenceExportPort` interface the scheduler depends on instead of the
// concrete `RunConfluenceExport` class — so this file's own tests never mock
// a type wiki/ owns outright in its own tests (rule-testing rule 4), the
// identical same-module-mocking mistake `app/run-confluence-export.ts`'s own
// domain/confluence-export-ports.ts header comment records fixing once
// already for `RunConfluenceExport`'s OWN dependencies.
//
// ONE deliberate divergence from community-detection-scheduler.ts's shape:
// that scheduler's `tenantIds` is a fixed, config-driven list — indexing/ has
// no per-tenant "is this batch job active for this tenant" signal to
// discover it from any other way. wiki/ DOES have one:
// `wiki.confluence_export_config`'s own `status = 'active'` column (Phase 4).
// So this scheduler re-resolves its candidate tenant set on EVERY tick via
// the injected `listActiveTenantIds` port, rather than a static list fixed at
// construction time — a tenant activating/disabling export between ticks is
// picked up on the very next tick with no restart required, matching this
// plan's own Phase 6 prose ("lists tenants with an active
// confluence_export_config row and runs RunConfluenceExport for each"). The
// composition root (apps/server/src/main.ts) implements this port by
// combining tenancy/'s existing `TenantLister` with `ConfluenceExportConfigStore
// .findByTenantId` — no new wiki/ port or migration needed for this (see
// main.ts's own wiring comment for the full reasoning).
//
// Contains NO export-walk business logic of its own — that belongs entirely
// to `RunConfluenceExport` (app/run-confluence-export.ts). This class's only
// job: start, stop, tick once per elapsed interval, increment the heartbeat
// counter EVERY tick — even with zero active tenants, even when a tick is
// skipped for already being in flight (**fixes a `plan-review` blocking
// finding**: without this, a crashed/stalled scheduler is indistinguishable
// from "no tenant currently has an active config," since
// `wiki_confluence_export_runs_total` — Phase 5 — only increments when a run
// actually happens) — run `RunConfluenceExport.execute` once per active
// tenant per tick, sequentially (mirrors the webhook drain loop's own
// per-container serialization, avoiding unnecessary intra-tick concurrency),
// never let one tenant's failure abort the rest of the tick, never overlap
// two concurrent ticks. An `already_running` outcome (the actual
// cross-caller lease-contention scenario — this tick's run racing a
// concurrent manual CLI trigger for the same tenant) is `RunConfluenceExport`'s
// own lease claim (Phase 5), not something this scheduler enforces itself;
// this scheduler simply calls the same lease-respecting use case the CLI
// does, so it treats `already_running` as a normal, non-error outcome, never
// retried within the same tick, never logged as a failure.

export interface ScheduledConfluenceExportTick {
  cancel(): void;
}

/** Schedules `callback` to run every `intervalMs`; returns a handle to
 * cancel it. Production default is `nodeConfluenceExportIntervalTick`
 * (below); tests inject their own to control exactly when `callback`
 * fires (rule-testing rule 6 — no sleep-based waits). */
export type ScheduleConfluenceExportTick = (
  callback: () => void,
  intervalMs: number,
) => ScheduledConfluenceExportTick;

/** The real, production `ScheduleConfluenceExportTick` — a thin wrapper over
 * `setInterval`/`clearInterval`. Never used directly in a test. */
export const nodeConfluenceExportIntervalTick: ScheduleConfluenceExportTick = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  return {
    cancel: () => clearInterval(handle),
  };
};

/** A small local port over `RunConfluenceExport.execute` — see this file's
 * header comment for why this scheduler depends on this interface rather
 * than the concrete `RunConfluenceExport` class. Any `RunConfluenceExportResult`
 * (app/run-confluence-export.ts) satisfies this structurally — the scheduler
 * only ever inspects `outcome`. */
export interface RunConfluenceExportPort {
  execute(input: { tenantId: string }): Promise<{ outcome: "completed" | "run_failed" | "already_running" }>;
}

export interface ConfluenceExportSchedulerOptions {
  /** How often to attempt a tick. */
  readonly intervalMs: number;
  /** Resolves the CURRENT candidate tenant set on every tick — see this
   * file's header comment for why this is a per-tick lookup, not a static
   * list fixed at construction time (unlike
   * `CommunityDetectionSchedulerOptions.tenantIds`). */
  readonly listActiveTenantIds: () => Promise<readonly string[]>;
  readonly runConfluenceExport: RunConfluenceExportPort;
  /** Injected so tests never depend on real timers (rule-testing rule 6).
   * Defaults to `nodeConfluenceExportIntervalTick` in production. */
  readonly scheduleTick?: ScheduleConfluenceExportTick;
  /** Called exactly once per tick, unconditionally — even when the tick is
   * skipped for already being in flight, even when `listActiveTenantIds`
   * resolves to zero tenants — BEFORE any tenant is resolved or run (this
   * file's header comment: `wiki_confluence_export_scheduler_ticks_total`). */
  readonly onTick?: () => void;
  /** `RunConfluenceExport.execute` already degrades per-node internally (see
   * that class's own doc comment) — this hook exists so a rejection this
   * scheduler's own call site didn't anticipate (e.g. a resolve-then-acquire
   * failure for a genuinely unusable tenant, or `listActiveTenantIds` itself
   * rejecting) never crashes the process or silently vanishes, and never
   * aborts the REST of the tick's tenants. A `listActiveTenantIds` rejection
   * is reported with the sentinel tenant id `"*"`, since no specific tenant
   * is implicated. */
  readonly onTenantError?: (tenantID: string, error: unknown) => void;
}

/**
 * Drives `RunConfluenceExport.execute({ tenantId })` for every tenant with an
 * active Confluence export config, on a fixed interval. No export-walk
 * business logic of its own (see module doc) — start, stop, tick once per
 * elapsed interval, never overlap two concurrent ticks, one tenant's failure
 * never aborts another's.
 */
export class ConfluenceExportScheduler {
  private handle: ScheduledConfluenceExportTick | null = null;
  private tickInFlight = false;

  constructor(private readonly options: ConfluenceExportSchedulerOptions) {}

  /** Idempotent — calling `start()` while already started is a no-op. */
  start(): void {
    if (this.handle) {
      return;
    }
    const scheduleTick = this.options.scheduleTick ?? nodeConfluenceExportIntervalTick;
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
   * Serialization: if a tick is already in flight when another is triggered,
   * the new one is skipped rather than queued or run concurrently — a full
   * multi-tenant export pass can easily outrun `intervalMs` (Phase 5's "no
   * skip-if-unchanged" design means every run re-synthesizes every page, so
   * a run can genuinely take a while). The heartbeat still fires even on a
   * skipped tick (this file's header comment).
   *
   * Sequential per tenant (not `Promise.all`): mirrors the webhook drain
   * loop's own per-container serialization and community-detection-scheduler's
   * own per-tenant sequencing — every tenant shares the same underlying
   * connection pool map, so running every tenant's (potentially large) export
   * pass concurrently would risk pool exhaustion for no throughput benefit
   * this batch job's own batch-window tolerance actually needs. Also bounds
   * one hung tenant's Confluence call (Phase 5's `CONFLUENCE_EXPORT_REQUEST_
   * TIMEOUT_MS`-bounded write client) to delaying the rest of the tick, not
   * blocking it indefinitely.
   */
  async tick(): Promise<void> {
    this.options.onTick?.();
    if (this.tickInFlight) {
      return;
    }
    this.tickInFlight = true;
    try {
      let tenantIds: readonly string[];
      try {
        tenantIds = await this.options.listActiveTenantIds();
      } catch (error) {
        this.options.onTenantError?.("*", error);
        return;
      }

      for (const tenantID of tenantIds) {
        try {
          await this.options.runConfluenceExport.execute({ tenantId: tenantID });
        } catch (error) {
          this.options.onTenantError?.(tenantID, error);
        }
      }
    } finally {
      this.tickInFlight = false;
    }
  }
}
