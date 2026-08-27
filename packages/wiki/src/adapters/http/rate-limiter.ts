// A real, testable rate-limiter for wiki/adapters/http (plan-phase-6.md "7.
// The HTTP edge + WikiRequestResolver": "RATE LIMITING lives here (in
// wiki/adapters/http), not in search/ — mandatory per the plan... A simple,
// real, testable mechanism (e.g. a token bucket per ingressKey/IP — your
// call, document it) is sufficient; this does not need to be
// production-grade sophisticated, but it must be REAL, not a no-op stub.").
//
// JUDGMENT CALL (see this stage's report): a per-key token bucket, keyed by
// the resolved `ingressKey` when one is available and falling back to the
// remote address otherwise (an unauthenticated/malformed request has no
// ingressKey yet — it must still be rate-limited, or an attacker with no
// valid key could flood the process for free). In-memory only (v1; no
// distributed store) — acceptable for the same reason `InMemoryBackfillThrottle`
// (connectors/runtime/) is in-memory-only: this is a single-process
// deployable (architecture.md "Bet" — modular monolith, one deployable).
//
// Deterministic and unit-testable: the clock is an injected `now()` function
// (rule-testing rule 6 — "no sleep-based waits... deterministic
// synchronization... fake clocks"), never `Date.now()` called directly
// inside the refill math.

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

/** How often `tryConsume` sweeps `buckets` for stale entries (a `code-review`
 *  finding: `buckets` grows one entry per distinct key seen — ingressKey or
 *  remote address — with no eviction, an unbounded leak under real
 *  internet-facing traffic or an attacker rotating source IPs specifically to
 *  defeat this). A full pass over the map is cheap relative to this
 *  interval, so gating it behind an elapsed-time check (rather than sweeping
 *  every call) keeps the common case at its original O(1) cost. */
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** v1 shipped defaults (`WIKI_RATE_LIMIT_CAPACITY`/`WIKI_RATE_LIMIT_REFILL_PER_SEC`,
 * config-tunable at the composition root) — generous enough for normal
 * browsing/search traffic from one reader, tight enough to bound a single
 * misbehaving/malicious key's request rate. */
export const DEFAULT_RATE_LIMIT_CAPACITY = 60;
export const DEFAULT_RATE_LIMIT_REFILL_PER_SECOND = 10;

/** `/wiki/api/answer`'s OWN dedicated bucket (docs/plans/plan-complete-
 * wiki.md Phase 3) — a fifth of the search defaults above, same "ship the
 * number, revisit with data" framing spec-wiki.md already uses elsewhere.
 * Deliberately tighter: unlike a plain search/page read, an answer request
 * can trigger a real LLM call (search/app.SynthesizeAnswer), so this bucket
 * bounds request VOLUME on the more expensive path independently of the
 * search/page bucket above — see `rateLimiterFor` (wiki-http-server.ts). */
export const DEFAULT_ANSWER_RATE_LIMIT_CAPACITY = 12;
export const DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND = 2;

/**
 * A real per-key token bucket. `tryConsume` is the ONLY method callers need:
 * it lazily creates a full bucket for a never-seen key, refills proportional
 * to elapsed time since the key's last request, then attempts to take one
 * token. Returns `true` (consumed) or `false` (rate-limited — the caller
 * must respond 429, never proceed to any `WikiContent`/`search/app` call).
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
      capacity: DEFAULT_RATE_LIMIT_CAPACITY,
      refillPerSecond: DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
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
