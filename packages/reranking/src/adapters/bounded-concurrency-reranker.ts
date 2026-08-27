import { RerankerCapacityExceededError } from "../domain/reranker-capacity-exceeded-error.js";
import type { Reranker } from "../domain/reranker.js";

/** Draft v1 default, mirroring the cap search/app's `Search` class used to
 * hard-code before this decorator existed (docs/plans/plan-cross-encoder-
 * reranking.md Phase 3/4). Configurable via `BoundedConcurrencyReranker`'s
 * constructor. */
export const DEFAULT_MAX_CONCURRENT = 4;

/**
 * `Reranker` decorator (architecture rule 8 — composition over inheritance
 * across module boundaries) enforcing a counting-semaphore cap on in-flight
 * `scorePairs` calls against the WRAPPED reranker's shared, CPU-bound
 * resource (e.g. `XenovaReranker`'s one ONNX pipeline).
 *
 * Previously this cap was hand-rolled as private state on search/app's
 * `Search` class — a red flag by architecture.md's own list ("a module
 * whose public surface is larger than its actual number of real consumers'
 * needs" — here the inverse: a capability every consumer of a shared
 * resource has to reimplement). Owning it here instead means the cap
 * travels WITH the resource: any process wiring a `Reranker` at its
 * composition root (today `apps/server/src/main.ts` and `wiki-admin-cli.ts`,
 * each independently) gets a correctly-shared cap for free by wrapping the
 * concrete adapter once, instead of re-deriving the same 8-line counter
 * per consumer.
 *
 * Never queues: a call issued while `maxConcurrent` are already in flight
 * rejects IMMEDIATELY with `RerankerCapacityExceededError` rather than
 * waiting for a slot — queuing would just convert a CPU bound into a
 * latency bound on the caller.
 *
 * A slot is held until the WRAPPED call actually settles — success or
 * failure — because this class `await`s it directly with no race against a
 * caller-side timeout. A caller (e.g. search/app's `withTimeout`) giving up
 * on WAITING for this call does not stop the real inference running inside
 * it — JS promises run to completion regardless of whether anything is
 * still awaiting them — so tying release to the caller's own timeout
 * instead of this class's own `await`/`finally` would let concurrent
 * inferences silently exceed `maxConcurrent`. `scorePairs`'s optional
 * `signal` param (code-review finding, fixed 2026-08-13) is this cap's
 * actual mitigation for that: forwarded straight through to `inner` (see
 * below), it lets an aborter-aware adapter (e.g. `XenovaReranker`, between
 * chunks) notice the caller gave up and settle sooner — shortening how long
 * a slot stays held under contention — without this class ever decoupling
 * slot release from real settlement.
 */
export class BoundedConcurrencyReranker implements Reranker {
  readonly model: string;

  private inFlight = 0;

  constructor(
    private readonly inner: Reranker,
    private readonly maxConcurrent: number = DEFAULT_MAX_CONCURRENT,
  ) {
    // Guards the same footgun at the adapter boundary that
    // `parseOptionalPositiveInteger` now guards at the config-loading
    // boundary (apps/server/src/config/reranking.config.ts, plan-audit
    // finding fixed 2026-08-13): a non-positive `maxConcurrent` — most
    // plausibly an explicit `0` meant as "unlimited" — makes `inFlight (0)
    // >= maxConcurrent` true on the very first call, permanently rejecting
    // every `scorePairs` call rather than either disabling the cap or using
    // the documented default. Any caller constructing this class directly
    // (tests, a future composition root) gets the same fail-fast protection
    // config-loading callers already do.
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error(`BoundedConcurrencyReranker: maxConcurrent must be a positive integer, got ${maxConcurrent}`);
    }
    this.model = inner.model;
  }

  async scorePairs(query: string, candidates: string[], signal?: AbortSignal): Promise<number[]> {
    if (this.inFlight >= this.maxConcurrent) {
      throw new RerankerCapacityExceededError(this.maxConcurrent);
    }
    this.inFlight++;
    try {
      // Forwarded, not consumed here (code-review finding, fixed
      // 2026-08-13): this class's own slot bookkeeping is still tied to
      // real settlement via this try/finally, exactly as its docstring
      // above requires — an aborter-aware wrapped adapter settling sooner
      // because IT noticed the signal is what shortens slot occupancy, not
      // any new logic in this decorator.
      return await this.inner.scorePairs(query, candidates, signal);
    } finally {
      this.inFlight--;
    }
  }

  /** Forwards to the wrapped reranker — a one-time startup call, not a
   * `scorePairs` call, so it does not consume a concurrency slot. */
  async warmup(): Promise<void> {
    await this.inner.warmup?.();
  }
}
