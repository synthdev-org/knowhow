// Pipeline stage 3's overfetch budget (spec-search.md "The Search pipeline",
// step 3; docs/plans/plan-phase-4.md "B.3 Retrieve": "request limit ×
// overfetch_factor candidates... floor 50, cap 500"). Named, configurable
// constants — never a magic number inline at the call site.

/** Draft v1 default multiplier (spec-search.md "The Search pipeline"). */
export const SEARCH_OVERFETCH_FACTOR = 5;
/** Never overfetch fewer than this many candidates, even for a tiny `limit`. */
export const SEARCH_OVERFETCH_FLOOR = 50;
/** Never overfetch more than this many candidates, even for a large `limit`. */
export const SEARCH_OVERFETCH_CAP = 500;

/**
 * `limit × factor`, clamped to `[floor, cap]`. Pure; no I/O.
 */
export function computeOverfetchLimit(
  limit: number,
  factor: number = SEARCH_OVERFETCH_FACTOR,
  floor: number = SEARCH_OVERFETCH_FLOOR,
  cap: number = SEARCH_OVERFETCH_CAP,
): number {
  return Math.min(cap, Math.max(floor, limit * factor));
}

/** plan-workstream-6.md A1/D3: the lookup route's reduced pool, per-field `min` against the configured value. */
export const LOOKUP_OVERFETCH_FACTOR = 2;
export const LOOKUP_OVERFETCH_FLOOR = 20;
