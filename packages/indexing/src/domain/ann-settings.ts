// Pure validation for pgvector HNSW query-time settings (plan-workstream-5.md
// Phase 3, A2). No I/O: the adapter applies the result via `set_config`.

export const EF_SEARCH_MIN = 1;
/** pgvector's own documented upper bound for `hnsw.ef_search`. */
export const EF_SEARCH_MAX = 1000;

/**
 * Validates a configured `hnsw.ef_search` and clamps it to `>= limit`
 * (pgvector returns at most `ef_search` rows from an index scan, so a smaller
 * value would silently short-fill a `LIMIT limit` query). Throws on a
 * non-integer or out-of-range configured value; the result is capped at
 * `EF_SEARCH_MAX` even when `limit` exceeds it.
 */
export function resolveEfSearch(configured: number, limit: number): number {
  if (!Number.isInteger(configured) || configured < EF_SEARCH_MIN || configured > EF_SEARCH_MAX) {
    throw new Error(`hnsw.ef_search must be an integer in [${EF_SEARCH_MIN}, ${EF_SEARCH_MAX}], got ${configured}`);
  }
  return Math.min(EF_SEARCH_MAX, Math.max(configured, Math.ceil(limit)));
}

/** `hnsw.iterative_scan` values (pgvector >= 0.8). `off` is the pgvector
 * default and is inert here: the adapter never issues the setting for it. */
export const ITERATIVE_SCAN_MODES = ["off", "relaxed_order", "strict_order"] as const;
export type IterativeScanMode = (typeof ITERATIVE_SCAN_MODES)[number];

/** Validates a configured iterative-scan mode; throws on anything else. The
 * validated string is the only value ever bound into `set_config`. */
export function parseIterativeScan(value: string): IterativeScanMode {
  if (!(ITERATIVE_SCAN_MODES as readonly string[]).includes(value)) {
    throw new Error(`hnsw.iterative_scan must be one of ${ITERATIVE_SCAN_MODES.join("|")}, got "${value}"`);
  }
  return value as IterativeScanMode;
}
