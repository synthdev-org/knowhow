// connectors/webhook's own rate limiter (spec-webhook-connector.md "Rate
// limiting / abuse"). Mirrors packages/wiki/src/adapters/http/rate-limiter.ts's
// and packages/accounts/src/adapters/http/rate-limiter.ts's own
// `TokenBucketRateLimiter` line for line — this repo's established
// convention is each module hand-rolls its own copy rather than importing
// another module's (architecture rule 5).
//
// Keyed per TOKEN, never per source IP (spec: "the callers are SaaS
// platforms with shared egress IPs, so IP-based limiting would be both
// porous and prone to collateral damage") — `webhook-receiver.ts` passes a
// hash of the raw path-segment token as the bucket key, never the raw token
// itself (this file's own key is opaque to it; the hashing decision lives at
// the call site, see that file's `rateLimitKey` for why).
//
// In-memory only (v1; no distributed store) — the same single-process
// deployable judgment call `InMemoryBackfillThrottle` (connectors/runtime/)
// and wiki's own rate limiter already document (architecture.md "Bet").
// Deterministic and unit-testable: the clock is an injected `now()` function
// (rule-testing rule 6 — no sleep-based waits).

export interface TokenBucketConfig {
  /** Maximum tokens a single key can hold (a burst allowance). */
  capacity: number;
  /** Tokens restored per second. */
  refillPerSecond: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

/** spec-webhook-connector.md "Rate limiting / abuse": "token bucket, default
 *  60 sustained requests/min, burst 120, per token." */
export const DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY = 120;
export const DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND = 1;

/** How often `tryConsume` sweeps `buckets` for stale entries (mirrors
 *  packages/wiki/src/adapters/http/rate-limiter.ts's own `DEFAULT_SWEEP_INTERVAL_MS`
 *  — a code-review finding there: `buckets` grows one entry per distinct key
 *  seen — here, a hash of the raw webhook path-segment token — with no
 *  eviction, an unbounded leak under a deployment that issues/rotates many
 *  webhook tokens over the life of one long-running process. That fix never
 *  propagated to this module's own hand-rolled copy. A full pass over the map
 *  is cheap relative to this interval, so gating it behind an elapsed-time
 *  check (rather than sweeping every call) keeps the common case at its
 *  original O(1) cost. */
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * A real per-key token bucket. `tryConsume` is the ONLY method callers need:
 * it lazily creates a full bucket for a never-seen key, refills proportional
 * to elapsed time since the key's last request, then attempts to take one
 * token. Returns `true` (consumed) or `false` (rate-limited — the caller
 * must respond `429`, never proceed to `ReceiveWebhook`).
 */
export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  /** Any bucket idle at least this long is guaranteed refilled back to
   *  `capacity` (refill is capped there) — indistinguishable from a
   *  never-seen key, since `tryConsume` lazily recreates an identical full
   *  bucket for one anyway. Safe to evict, never a behavior change. */
  private readonly fullRefillMs: number;
  private lastSweepMs: number;

  constructor(
    private readonly config: TokenBucketConfig = {
      capacity: DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY,
      refillPerSecond: DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND,
    },
    private readonly now: () => number = () => Date.now(),
    private readonly sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS,
  ) {
    this.fullRefillMs = (this.config.capacity / this.config.refillPerSecond) * 1000;
    this.lastSweepMs = this.now();
  }

  /** Exposed for tests/observability only — never read by `tryConsume`'s own
   *  logic. Proves the sweep actually shrinks `buckets` rather than just
   *  trusting the implementation. */
  get bucketCount(): number {
    return this.buckets.size;
  }

  tryConsume(key: string): boolean {
    const nowMs = this.now();
    this.sweepStaleBucketsIfDue(nowMs);

    const existing = this.buckets.get(key);
    const bucket: BucketState = existing ?? { tokens: this.config.capacity, lastRefillMs: nowMs };

    const elapsedSeconds = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
    const refilled = Math.min(this.config.capacity, bucket.tokens + elapsedSeconds * this.config.refillPerSecond);

    if (refilled < 1) {
      this.buckets.set(key, { tokens: refilled, lastRefillMs: nowMs });
      return false;
    }

    this.buckets.set(key, { tokens: refilled - 1, lastRefillMs: nowMs });
    return true;
  }

  private sweepStaleBucketsIfDue(nowMs: number): void {
    if (nowMs - this.lastSweepMs < this.sweepIntervalMs) {
      return;
    }
    this.lastSweepMs = nowMs;
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.lastRefillMs >= this.fullRefillMs) {
        this.buckets.delete(key);
      }
    }
  }
}
