import type { Meter } from "@opentelemetry/api";

export const AUDIT_TICK_INTERVAL_MS = 15_000;
export const AUDIT_TICK_TIMEOUT_MS = 25_000;
// While a plugin tick stays outstanding, at most one warn line per window.
export const AUDIT_TICK_WARN_WINDOW_MS = 60_000;

/**
 * Drives the audit plugin's periodic work. The plugin owns no timers, so the host calls `tick()` with no arguments every 15 s.
 * Strictly non-overlapping: the slot is released only when the plugin's promise settles. The 25 s timeout only classifies the
 * outcome (`timeout`, logged); a call that is still outstanding at a later interval makes that interval `skipped`, so a plugin that
 * never settles costs one stuck call, not one per interval. Errors are counted and never fatal. Nothing starts without an audit facet.
 */
export function startAuditTick(tick: (() => Promise<void>) | undefined, meter: Meter): () => void {
  if (tick === undefined) return () => undefined;
  // `outcome` is ok | failed | timeout | skipped. Alert on a run of non-ok outcomes: delivery and retention both depend on this tick.
  const runs = meter.createCounter("knowhow.accounts.audit.tick");
  // Seeded so "absent" and "zero" differ on a dashboard.
  try {
    for (const outcome of ["ok", "failed", "timeout", "skipped"]) runs.add(0, { outcome });
  } catch {
    // A broken meter must not stop the host starting.
  }
  let outstandingSince: number | undefined;
  let lastWarnAt = -Infinity;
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
    outstandingSince = Date.now();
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
      // eslint-disable-next-line no-console
      console.error("audit: tick failed", { error: outcome === "timeout" ? "TimeoutError" : error instanceof Error ? error.name : "unknown" });
    };
    const timeout = setTimeout(() => finish("timeout"), AUDIT_TICK_TIMEOUT_MS);
    timeout.unref();
    // Promise.resolve().then also catches a synchronous throw from the plugin, which would otherwise crash the process.
    Promise.resolve()
      .then(() => tick())
      .then(
        () => finish("ok"),
        (error: unknown) => finish("failed", error),
      )
      .finally(() => {
        clearTimeout(timeout);
        outstandingSince = undefined;
      })
      .catch(() => undefined); // a broken meter must not become an unhandled rejection
  }, AUDIT_TICK_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
