// RAPTOR batch-job visibility (docs/plans/plan-workstream-4.md Phase 3a, O2).
//
// `BuildRaptorTree.execute` clears the tenant's summaries first, swallows
// per-cluster failures (`onClusterFailure`, which carries no tenant) and
// returns `{levelsBuilt, summariesCreated}` normally — so neither
// `onTenantError` nor the result alone separates an empty corpus from a
// total failure. This factory holds a tiny closure `{tenant, failures}` and
// returns the three hooks `main.ts` wires; it holds no module ports and
// imports nothing from `@knowhow/*`.
//
// Valid only because exactly one `RaptorScheduler` is constructed and its
// `tick()` is sequential and non-overlapping (`tickInFlight`), so one shared
// `{tenant, failures}` pair is never interleaved.
//
// Logging must never break the scheduler: every log call is log-and-swallow
// (`onTenantError` runs inside `tick()`'s catch, where a throw would escape
// as an unhandled rejection and abort the remaining tenants).
//
// Log hygiene: only `error.name`/status are logged — never `error.message`,
// `error.cause`, response bodies or cluster text (provider
// errors can echo tenant content up to `confidential`).

export interface RaptorJobLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type RaptorRunOutcome = "ok" | "partial" | "emptied" | "malformed" | "rejected";

/**
 * Metric hooks, wired from main.ts like the other optional callbacks. Logs
 * alone can't alert on "the job never ran" (the scheduler does not tick at
 * start, default interval 6h), so a successful run also stamps a timestamp.
 */
export interface RaptorJobMetrics {
  recordRun(tenantID: string, outcome: RaptorRunOutcome, durationMs: number | undefined): void;
  /** Epoch seconds of the end of a run that did not empty the set. */
  recordSuccess(tenantID: string, epochSeconds: number): void;
}

export interface RaptorTreeExecutor {
  execute(tenantID: string): Promise<unknown>;
}

/** Grep-able strings (documented in docs/ops/hosting.md "Retrieval switches"). */
export const RAPTOR_RUN_LOG_PREFIX = "raptor-job: run";
export const RAPTOR_TENANT_ERROR_LOG_PREFIX = "raptor-job: tenant run rejected";

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const status = (error as { status?: unknown }).status;
    const statusPart = typeof status === "number" ? ` status=${status}` : "";
    return `${error.name}${statusPart}`;
  }
  return `non-error thrown (${typeof error})`;
}

function readCount(result: unknown, key: "summariesCreated"): number | null {
  if (typeof result !== "object" || result === null) {
    return null;
  }
  const value = (result as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readLevels(result: unknown): number | null {
  if (typeof result !== "object" || result === null) {
    return null;
  }
  const value = (result as Record<string, unknown>).levelsBuilt;
  return Array.isArray(value) ? value.length : null;
}

export interface RaptorJobVisibility {
  onClusterFailure: (level: number, error: unknown) => void;
  wrap: (inner: RaptorTreeExecutor) => RaptorTreeExecutor;
  onTenantError: (tenantID: string, error: unknown) => void;
}

export function createRaptorJobVisibility(
  logger: RaptorJobLogger,
  now: () => Date = () => new Date(),
  metrics?: RaptorJobMetrics,
): RaptorJobVisibility {
  let tenant: string | null = null;
  let failures = 0;

  const safe = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // swallow: logging must never break the scheduler
    }
  };

  const onClusterFailure = (level: number, error: unknown): void => {
    failures += 1;
    safe(() => logger.warn(`raptor-job: cluster failure tenant=${tenant ?? "unknown"} level=${level} ${describeError(error)}`));
  };

  const wrap = (inner: RaptorTreeExecutor): RaptorTreeExecutor => ({
    async execute(tenantID: string): Promise<unknown> {
      tenant = tenantID;
      failures = 0;
      const startedAtMs = now().getTime();
      try {
        const result = await inner.execute(tenantID);
        const created = readCount(result, "summariesCreated");
        const levels = readLevels(result);
        const runFailures = failures;
        const endedAt = now();
        const durationMs = endedAt.getTime() - startedAtMs;
        const outcome: RaptorRunOutcome =
          created === null || levels === null
            ? "malformed"
            : runFailures > 0 && created === 0
              ? "emptied"
              : runFailures > 0
                ? "partial"
                : "ok";
        const line =
          `${RAPTOR_RUN_LOG_PREFIX} tenant=${tenantID} levelsBuilt=${levels ?? "?"} ` +
          `summariesCreated=${created ?? "?"} failures=${runFailures} durationMs=${durationMs} at=${endedAt.toISOString()}`;
        safe(() => {
          metrics?.recordRun(tenantID, outcome, durationMs);
          if (outcome === "ok" || outcome === "partial") {
            metrics?.recordSuccess(tenantID, Math.floor(endedAt.getTime() / 1000));
          }
        });
        safe(() => {
          if (created === null || levels === null) {
            logger.warn(`${line} (malformed result)`);
          } else if (runFailures > 0 && created === 0) {
            logger.error(line);
          } else if (runFailures > 0) {
            logger.warn(line);
          } else {
            logger.info(line);
          }
        });
        return result;
      } finally {
        tenant = null;
        failures = 0;
      }
    },
  });

  const onTenantError = (tenantID: string, error: unknown): void => {
    safe(() => metrics?.recordRun(tenantID, "rejected", undefined));
    safe(() => logger.error(`${RAPTOR_TENANT_ERROR_LOG_PREFIX} tenant=${tenantID} ${describeError(error)}`));
  };

  return { onClusterFailure, wrap, onTenantError };
}
