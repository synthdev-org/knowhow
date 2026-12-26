import type { Meter } from "@opentelemetry/api";
import { TimeoutError, withTimeout } from "@knowhow/timeouts";

export const SSO_PURGE_INTERVAL_MS = 10 * 60 * 1000;
export const SSO_PURGE_TIMEOUT_MS = 60_000;

/** Periodic cleanup of expired login attempts; errors are logged, never fatal. */
export function startSsoAttemptPurge(purge: (() => Promise<void>) | undefined, meter: Meter): () => void {
  if (purge === undefined) return () => undefined;
  const runs = meter.createCounter("knowhow.sso.purge.runs");
  // Alert on `now - last_success` growing past a few intervals: a stalled purge lets the plugin's attempts table grow unbounded.
  let lastSuccessSeconds = Date.now() / 1000;
  meter.createObservableGauge("knowhow.sso.purge.last_success_timestamp_seconds").addCallback((r) => {
    r.observe(lastSuccessSeconds);
  });
  // Bounded (architecture rule 12): a hung plugin call times out, and a tick never starts while the previous one runs.
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    // Promise.resolve().then also catches a synchronous throw from the plugin, which would otherwise crash the process.
    withTimeout(Promise.resolve().then(purge), SSO_PURGE_TIMEOUT_MS, "sso purgeExpiredAttempts")
      .then(() => {
        lastSuccessSeconds = Date.now() / 1000;
        runs.add(1, { outcome: "ok" });
      })
      .catch((error: unknown) => {
        runs.add(1, { outcome: error instanceof TimeoutError ? "timeout" : "error" });
        // eslint-disable-next-line no-console
        console.error("sso-plugin: purge of expired login attempts failed", error);
      })
      .finally(() => {
        running = false;
      });
  }, SSO_PURGE_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
