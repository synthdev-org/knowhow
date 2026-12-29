// plan-workstream-5.md Phase 3: boot-time capability probe for
// INDEXING_HNSW_EF_SEARCH / INDEXING_HNSW_ITERATIVE_SCAN. `hnsw.ef_search`
// exists when pgvector (>= 0.5) is loaded, `hnsw.iterative_scan` only from
// 0.8. If `set_config` named an unknown GUC every dense query would fail, so a
// knob whose probe fails is dropped (run as unset) and logged once — a bad
// setting must never take search down.

interface ProbePool {
  query(sql: string): Promise<unknown>;
}

type LogError = (message: string, fields: { errorName: string }) => void;
const defaultLog: LogError = (m, f) => {
  console.error(m, f);
};

async function probeGuc(pool: ProbePool, guc: string, envVar: string, logError: LogError): Promise<boolean> {
  try {
    // One statement so it runs on one connection: the vector cast loads
    // pgvector (which defines the GUCs in _PG_init) before current_setting.
    await pool.query(`SELECT '[1]'::vector, current_setting('${guc}')`);
    return true;
  } catch (error) {
    logError(`indexing: ${envVar} ignored — pgvector ${guc} probe failed (config may be fine: a transient DB error also lands here; restart to re-probe)`, {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return false;
  }
}

export async function probeEfSearch(
  pool: ProbePool,
  configured: number | undefined,
  logError: LogError = defaultLog,
): Promise<number | undefined> {
  if (configured === undefined) {
    return undefined;
  }
  return (await probeGuc(pool, "hnsw.ef_search", "INDEXING_HNSW_EF_SEARCH", logError)) ? configured : undefined;
}

/** `off` is inert: returned as undefined without touching the pool. */
export async function probeIterativeScan<T extends string>(
  pool: ProbePool,
  configured: T | undefined,
  logError: LogError = defaultLog,
): Promise<Exclude<T, "off"> | undefined> {
  if (configured === undefined || configured === "off") {
    return undefined;
  }
  return (await probeGuc(pool, "hnsw.iterative_scan", "INDEXING_HNSW_ITERATIVE_SCAN", logError))
    ? (configured as Exclude<T, "off">)
    : undefined;
}

/** Builds the `onDenseArmOutcome` callback: duration histogram always, short
 * counter when fewer rows than `limit` came back. Labels: `shape` only. */
export function makeDenseArmRecorder(
  duration: { record(ms: number, attrs: { shape: string }): void },
  shortFill: { add(n: number, attrs: { shape: string }): void },
): (o: { rows: number; limit: number; shape: string; durationMs: number }) => void {
  return ({ rows, limit, shape, durationMs }) => {
    duration.record(durationMs, { shape });
    if (rows < limit) {
      shortFill.add(1, { shape });
    }
  };
}
