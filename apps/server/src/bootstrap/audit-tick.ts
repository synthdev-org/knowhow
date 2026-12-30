import type { Meter } from "@opentelemetry/api";
import { TimeoutError, withTimeout } from "@knowhow/timeouts";

export const AUDIT_TICK_INTERVAL_MS = 15_000;
export const AUDIT_TICK_TIMEOUT_MS = 25_000;

/**
 * Drives the audit plugin's periodic work. The plugin owns no timers, so the host calls `tick()` with no arguments every 15 s.
 * Never overlapping, bounded by a timeout, errors counted and never fatal. Nothing starts when there is no audit facet.
 */
export function startAuditTick(tick: (() => Promise<void>) | undefined, meter: Meter): () => void {
  if (tick === undefined) return () => undefined;
  // `outcome` is ok | failed | timeout. Alert on a run of non-ok outcomes: delivery and retention both depend on this tick.
  const runs = meter.createCounter("knowhow.accounts.audit.tick");
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    // Promise.resolve().then also catches a synchronous throw from the plugin, which would otherwise crash the process.
    withTimeout(Promise.resolve().then(() => tick()), AUDIT_TICK_TIMEOUT_MS, "audit tick")
      .then(() => {
        runs.add(1, { outcome: "ok" });
      })
      .catch((error: unknown) => {
        runs.add(1, { outcome: error instanceof TimeoutError ? "timeout" : "failed" });
        // The error name only: a message could carry event content.
        // eslint-disable-next-line no-console
        console.error("audit: tick failed", { error: error instanceof Error ? error.name : "unknown" });
      })
      .finally(() => {
        running = false;
      });
  }, AUDIT_TICK_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
