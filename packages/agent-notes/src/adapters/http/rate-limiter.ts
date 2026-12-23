/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// DELIBERATE DEBT (plan-agent-notes.md S5): a fourth hand-copy of `TokenBucketRateLimiter`, taken from
// packages/connectors/webhook/src/adapters/http/rate-limiter.ts (the same copy wiki/ and accounts/ already carry).
// This repo's convention is that each module owns its own copy rather than importing another module's
// (architecture rule 5/14); a shared primitive is a separate, reviewed extraction. Differences from the webhook copy:
// no default config (the caller passes the agent-notes limits, R18) and no webhook-named constants. Keep logic in
// step with the original when either changes.
//
// In-memory, per process (the single-process bet; a restart resets it, durable caps R19-R19b are the backstop).
// The clock is an injected `now()` (rule-testing rule 6).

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

/** How often `tryConsume` sweeps `buckets` for stale entries (mirrors
 *  the webhook limiter's own `DEFAULT_SWEEP_INTERVAL_MS`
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
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly config: TokenBucketConfig,
    private readonly now: () => number = () => Date.now(),
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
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
