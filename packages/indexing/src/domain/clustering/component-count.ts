// Chooses the GMM component count ("K") for one RAPTOR clustering pass —
// a declared tuning deferral (docs/plans/plan-phase-5.md "Seam issues/open
// questions": "GMM component count ... starting-value/tuning choices for the
// BuildRaptorTree ... implementer"). Heuristic: aim for roughly
// `targetClusterSize` members per component on average, clamped to a sane
// [minComponents, n] range. This is NOT the RAPTOR paper's own selection
// procedure (which fits several candidate K via BIC and picks the best) —
// that is a real optimization deferred past MVP; documented here as the
// judgment call it is, not a silent gap. Pure, deterministic, no I/O —
// domain-owned (architecture rule 2), exercised directly in tests
// (rule-testing rule 4).

export interface ComponentCountOptions {
  /** Target average member count per cluster. Default 5 — small enough that
   * a handful of closely related chunks/summaries can still form a cluster,
   * large enough that this doesn't degenerate into one component per input
   * at typical corpus sizes. */
  targetClusterSize?: number;
  /** Never chooses fewer than this many components when `n` allows it — a
   * single-component GMM isn't really "clustering" at all. Default 2. */
  minComponents?: number;
}

const DEFAULT_TARGET_CLUSTER_SIZE = 5;
const DEFAULT_MIN_COMPONENTS = 2;

/**
 * `n` = 0 -> 0 (nothing to cluster). Otherwise clamps
 * `round(n / targetClusterSize)` into `[min(minComponents, n), n]`.
 */
export function chooseComponentCount(n: number, opts: ComponentCountOptions = {}): number {
  if (n <= 0) {
    return 0;
  }
  const targetClusterSize = opts.targetClusterSize ?? DEFAULT_TARGET_CLUSTER_SIZE;
  const minComponents = opts.minComponents ?? DEFAULT_MIN_COMPONENTS;

  const raw = Math.round(n / targetClusterSize);
  const lowerBounded = Math.max(raw, Math.min(minComponents, n));
  return Math.min(lowerBounded, n);
}
