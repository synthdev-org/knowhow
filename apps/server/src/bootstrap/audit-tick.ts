import type { Meter } from "@opentelemetry/api";

export const AUDIT_TICK_INTERVAL_MS = 15_000;
export const AUDIT_TICK_TIMEOUT_MS = 25_000;
// A tick that has not settled by now is abandoned (10 times the timeout): the host stops waiting for it so periodic work can resume.
export const AUDIT_TICK_HARD_CEILING_MS = 10 * AUDIT_TICK_TIMEOUT_MS;
// While a plugin tick stays outstanding, at most one warn line per window.
export const AUDIT_TICK_WARN_WINDOW_MS = 60_000;

/**
 * Drives the audit plugin's periodic work. The plugin owns no timers, so the host calls `tick()` with no arguments every 15 s.
 * Non-overlapping: the slot is released when the plugin's promise settles. The 25 s timeout only classifies the
 * outcome (`timeout`, logged); a call that is still outstanding at a later interval makes that interval `skipped`, so a plugin that
 * never settles costs one stuck call, not one per interval. Only a call that never settles is given up on: after the hard ceiling
 * (`AUDIT_TICK_HARD_CEILING_MS`, 250 s) the host stops waiting, counts `reclaimed`, logs one warn and frees the slot, so a stuck plugin costs
 * at most one abandoned call per ceiling and never stops delivery and retention for good. A run token keeps the abandoned call's late settle
 * from touching the slot of the run that replaced it. Errors are counted and never fatal. Nothing starts without an audit facet.
 */
export function startAuditTick(tick: (() => Promise<void>) | undefined, meter: Meter): () => void {
  if (tick === undefined) return () => undefined;
  // `outcome` is ok | failed | timeout | skipped | reclaimed (a call given up on after the hard ceiling, counted on top of its `timeout`). Alert on a run of non-ok outcomes: delivery and retention both depend on this tick.
  const runs = meter.createCounter("knowhow.accounts.audit.tick");
  // Seeded so "absent" and "zero" differ on a dashboard.
  try {
    for (const outcome of ["ok", "failed", "timeout", "skipped", "reclaimed"]) runs.add(0, { outcome });
  } catch {
    // A broken meter must not stop the host starting.
  }
  // Real duration of each plugin tick, recorded when its promise settles (a timeout only classifies it; a tick that never settles is not recorded).
  const duration = meter.createHistogram("knowhow.accounts.audit.tick.duration", { description: "audit plugin tick duration", unit: "s", advice: { explicitBucketBoundaries: [1, 5, 10, 25, 60, 250] } });
  let outstandingSince: number | undefined;
  // Which run holds the slot: a settle from an abandoned run must not free the slot of the one that came after it.
  let runId = 0;
  let holder: number | undefined;
  let lastWarnAt = -Infinity;
  // A failing plugin fails every 15 s: the failure line is limited to one per window, with the count held back.
  let lastFailAt = -Infinity;
  let failHeld = 0;
  const timer = setInterval(() => {
    if (outstandingSince !== undefined) {
      try {
        runs.add(1, { outcome: "skipped" });
      } catch {
        // A broken meter must not throw out of the timer callback: that would be an uncaught exception.
      }
      const now = Date.now();
      if (now - lastWarnAt >= AUDIT_TICK_WARN_WINDOW_MS) {
        lastWarnAt = now;
        // eslint-disable-next-line no-console
        console.warn("audit: plugin tick still outstanding", { outstandingSeconds: Math.round((now - outstandingSince) / 1000) });
      }
      return;
    }
    const startedAt = Date.now();
    outstandingSince = startedAt;
    const run = ++runId;
    holder = run;
    const release = (): void => {
      if (holder !== run) return;
      holder = undefined;
      outstandingSince = undefined;
    };
    const recordDuration = (): void => {
      try {
        duration.record(Math.max(0, Date.now() - startedAt) / 1000);
      } catch {
        // A broken meter must not become an unhandled rejection.
      }
    };
    let counted = false;
    // The error name only: a message could carry event content.
    const finish = (outcome: "ok" | "failed" | "timeout", error?: unknown): void => {
      if (counted) return;
      counted = true;
      try {
        runs.add(1, { outcome });
      } catch {
        // `finish("timeout")` runs from a timer callback: a throw here would be an uncaught exception.
      }
      if (outcome === "ok") return;
      const now = Date.now();
      if (now - lastFailAt < AUDIT_TICK_WARN_WINDOW_MS) {
        failHeld += 1;
        return;
      }
      lastFailAt = now;
      const suppressed = failHeld;
      failHeld = 0;
      // eslint-disable-next-line no-console
      console.error("audit: tick failed", { outcome, elapsedMs: now - startedAt, suppressed, error: outcome === "timeout" ? "TimeoutError" : error instanceof Error ? error.name : "unknown" });
    };
    const timeout = setTimeout(() => {
      finish("timeout");
    }, AUDIT_TICK_TIMEOUT_MS);
    timeout.unref();
    const ceiling = setTimeout(() => {
      if (holder !== run) return;
      try {
        runs.add(1, { outcome: "reclaimed" });
      } catch {
        // Runs from a timer callback: a throw here would be an uncaught exception.
      }
      // eslint-disable-next-line no-console
      console.warn("audit: plugin tick abandoned after the hard ceiling", { ceilingSeconds: AUDIT_TICK_HARD_CEILING_MS / 1000 });
      release();
    }, AUDIT_TICK_HARD_CEILING_MS);
    ceiling.unref();
    // Promise.resolve().then also catches a synchronous throw from the plugin, which would otherwise crash the process.
    Promise.resolve()
      .then(() => tick())
      .then(
        () => {
          recordDuration();
          finish("ok");
        },
        (error: unknown) => {
          recordDuration();
          finish("failed", error);
        },
      )
      .finally(() => {
        clearTimeout(timeout);
        clearTimeout(ceiling);
        release();
      })
      .catch(() => undefined); // a broken meter must not become an unhandled rejection
  }, AUDIT_TICK_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
