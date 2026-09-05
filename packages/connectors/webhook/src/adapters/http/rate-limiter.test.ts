import { describe, expect, it } from "vitest";

import { DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY, DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND, TokenBucketRateLimiter } from "./rate-limiter.js";

describe("TokenBucketRateLimiter", () => {
  it("allows up to `capacity` requests for a fresh key with no time elapsed", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 3, refillPerSecond: 1 }, () => now);

    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(false); // 4th request, no elapsed time to refill
  });

  it("refills proportionally to elapsed time, never exceeding capacity", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);

    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(false);

    now = 500; // 0.5s elapsed -> 0.5 tokens refilled, still < 1
    expect(limiter.tryConsume("token-a")).toBe(false);

    now = 1000; // 1s elapsed total -> 1 token refilled
    expect(limiter.tryConsume("token-a")).toBe(true);

    now = 10_000; // way more than enough to fully refill to capacity
    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(false); // capped at capacity, not unbounded
  });

  it("tracks separate buckets per token — one token's exhaustion never blocks another's", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1 }, () => now);

    expect(limiter.tryConsume("token-a")).toBe(true);
    expect(limiter.tryConsume("token-a")).toBe(false);
    expect(limiter.tryConsume("token-b")).toBe(true);
  });

  it("uses the spec default (burst 120, 60/min sustained refill) when no config is given", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter(undefined, () => now);

    for (let i = 0; i < 120; i += 1) {
      expect(limiter.tryConsume("token-a")).toBe(true);
    }
    expect(limiter.tryConsume("token-a")).toBe(false);
  });

  it("sustains exactly the exported default refill rate (60/min = 1/sec) against real elapsed time, not a hand-picked config", () => {
    // Distinct from the burst test above (which never advances the clock):
    // this exercises DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND itself,
    // proving the exported constant (1) really means "1 new token/sec", not
    // just that some unspecified refill eventually happens.
    expect(DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY).toBe(120);
    expect(DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND).toBe(1);

    let now = 0;
    const limiter = new TokenBucketRateLimiter(undefined, () => now);
    for (let i = 0; i < DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY; i += 1) {
      expect(limiter.tryConsume("token-sustained")).toBe(true);
    }
    expect(limiter.tryConsume("token-sustained")).toBe(false);

    now += 999; // just under 1 real second later — not yet a full token
    expect(limiter.tryConsume("token-sustained")).toBe(false);

    now += 1; // exactly 1 real second elapsed total -> exactly 1 token refilled
    expect(limiter.tryConsume("token-sustained")).toBe(true);
    expect(limiter.tryConsume("token-sustained")).toBe(false);

    now += 60_000; // 60 more real seconds -> 60 tokens refilled (well under capacity)
    for (let i = 0; i < 60; i += 1) {
      expect(limiter.tryConsume("token-sustained")).toBe(true);
    }
    expect(limiter.tryConsume("token-sustained")).toBe(false);
  });

  describe("stale bucket eviction", () => {
    it("evicts a fully-refilled-idle bucket once the sweep interval elapses, without changing tryConsume's outcome", () => {
      let now = 0;
      const sweepIntervalMs = 1000;
      const limiter = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now, sweepIntervalMs);

      limiter.tryConsume("key-a");
      expect(limiter.bucketCount).toBe(1);

      // Idle long enough to be fully refilled (capacity/refillPerSecond = 2s)
      // AND past the sweep interval — the next tryConsume call (any key)
      // should sweep key-a's now-stale entry out.
      now = 2500;
      limiter.tryConsume("key-b");

      expect(limiter.bucketCount).toBe(1); // key-a evicted, key-b's own fresh entry remains
    });

    it("never evicts a bucket that hasn't had time to fully refill yet", () => {
      let now = 0;
      const sweepIntervalMs = 100;
      const limiter = new TokenBucketRateLimiter({ capacity: 5, refillPerSecond: 1 }, () => now, sweepIntervalMs);

      limiter.tryConsume("key-a"); // 4 tokens left — not yet fully refilled
      now = 200; // past the sweep interval, but nowhere near the 5s full-refill time
      limiter.tryConsume("key-b");

      expect(limiter.bucketCount).toBe(2); // key-a survives — still meaningfully rate-limited
    });

    it("does not sweep on every call — only once the sweep interval has elapsed", () => {
      let now = 0;
      const sweepIntervalMs = 10_000;
      const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1 }, () => now, sweepIntervalMs);

      limiter.tryConsume("key-a");
      now = 5000; // fully refilled (1s), but well before the 10s sweep interval
      limiter.tryConsume("key-b");

      expect(limiter.bucketCount).toBe(2); // no sweep has run yet — nothing evicted
    });
  });
});
