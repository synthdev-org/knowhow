// Cross-module port calls are handled like remote calls (architecture rule
// 12; spec-search.md "Degradation and failure handling": "Never retried in a
// loop inside the use case beyond one immediate retry — reads are
// idempotent, but hammering a struggling data owner is a caller decision, not
// ours."). Every `IndexQuery.*` call site in this module's use cases goes
// through this one helper so the "at most one immediate retry" rule is
// structural, not something each call site has to remember.

/**
 * Calls `fn` once; on failure, calls it exactly once more. The second
 * failure (if any) propagates to the caller unchanged — callers wrap it in
 * the appropriate typed degradation error (`SearchUnavailable` /
 * `IndexQueryUnavailable`). All calls made through this helper in this
 * module are idempotent reads, so retrying is always safe.
 */
export async function callWithOneRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    return fn();
  }
}
