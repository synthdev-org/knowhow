/**
 * Thrown by `BoundedConcurrencyReranker` (adapters/) when a `scorePairs`
 * call arrives while the wrapped `Reranker`'s configured concurrency cap is
 * already fully in flight. A typed error rather than a queued wait — never
 * queuing is the point (a queue would just convert a CPU bound into a
 * latency bound on the caller) — so a port consumer's existing
 * error-handling path (e.g. search/app's Search.rerank, which already
 * degrades to unmodified ranking on ANY thrown error) handles this the same
 * way it handles a timeout or a model crash, with no special-casing needed.
 */
export class RerankerCapacityExceededError extends Error {
  constructor(maxConcurrent: number) {
    super(`Reranker capacity exceeded: ${maxConcurrent} scorePairs call(s) already in flight`);
    this.name = "RerankerCapacityExceededError";
  }
}
