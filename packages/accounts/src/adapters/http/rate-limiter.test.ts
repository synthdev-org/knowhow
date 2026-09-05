import { describe, expect, it } from "vitest";

import {
  APIKEY_ISSUE_TENANT_LIMIT,
  AUTH_EMAIL_LIMIT,
  AUTH_IP_LIMIT,
  CONNECTOR_ACTION_TENANT_LIMIT,
  INVITE_TENANT_LIMIT,
  LLM_USAGE_EXPORT_TENANT_LIMIT,
  OIDC_CONFIG_TENANT_LIMIT,
  TokenBucketRateLimiter,
} from "./rate-limiter.js";

describe("TokenBucketRateLimiter", () => {
  it("allows up to `capacity` requests for a fresh key with no time elapsed", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 3, refillPerSecond: 1 }, () => now);

    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(false); // 4th request, no elapsed time to refill
  });

  it("refills proportionally to elapsed time, never exceeding capacity", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);

    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(false);

    now = 500; // 0.5s elapsed -> 0.5 tokens refilled, still < 1
    expect(limiter.tryConsume("key-a")).toBe(false);

    now = 1000; // 1s elapsed total -> 1 token refilled
    expect(limiter.tryConsume("key-a")).toBe(true);

    now = 10_000; // way more than enough to fully refill to capacity
    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(false); // capped at capacity, not unbounded
  });

  it("tracks separate buckets per key — one key's exhaustion never blocks another's", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1 }, () => now);

    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.tryConsume("key-a")).toBe(false);
    expect(limiter.tryConsume("key-b")).toBe(true);
  });

  it("evicts a fully-refilled-idle bucket once the sweep interval elapses, without changing tryConsume's outcome", () => {
    let now = 0;
    const sweepIntervalMs = 1000;
    const limiter = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now, sweepIntervalMs);

    expect(limiter.tryConsume("key-a")).toBe(true);
    expect(limiter.bucketCount).toBe(1);

    // key-a goes idle long enough to fully refill (2s) AND past the sweep
    // interval (1s) — the next tryConsume call (any key) should sweep
    // key-a's now-stale entry out.
    now = 2000;
    expect(limiter.tryConsume("key-b")).toBe(true);
    expect(limiter.bucketCount).toBe(1); // key-a evicted, key-b's own fresh entry remains
  });

  it("does not evict a bucket that hasn't had time to fully refill yet", () => {
    let now = 0;
    const sweepIntervalMs = 100;
    const limiter = new TokenBucketRateLimiter({ capacity: 5, refillPerSecond: 1 }, () => now, sweepIntervalMs);

    expect(limiter.tryConsume("key-a")).toBe(true);
    now = 200; // past the sweep interval, but nowhere near the 5s full-refill time
    expect(limiter.tryConsume("key-b")).toBe(true);
    expect(limiter.bucketCount).toBe(2); // key-a survives — still meaningfully rate-limited
  });

  it("does not sweep on every call — only once the sweep interval has elapsed", () => {
    let now = 0;
    const sweepIntervalMs = 10_000;
    const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1 }, () => now, sweepIntervalMs);

    expect(limiter.tryConsume("key-a")).toBe(true);
    now = 5000; // fully refilled (1s), but well before the 10s sweep interval
    expect(limiter.tryConsume("key-b")).toBe(true);
    expect(limiter.bucketCount).toBe(2); // no sweep has run yet — nothing evicted
  });
});

describe("named default buckets", () => {
  it("AUTH_IP_LIMIT is capacity 10, refilling one token every 5 seconds", () => {
    expect(AUTH_IP_LIMIT).toEqual({ capacity: 10, refillPerSecond: 0.2 });
  });

  it("AUTH_EMAIL_LIMIT is capacity 5, refilling one token per minute", () => {
    expect(AUTH_EMAIL_LIMIT).toEqual({ capacity: 5, refillPerSecond: 1 / 60 });
  });

  it("INVITE_TENANT_LIMIT is capacity 20, refilling one token every 3 minutes", () => {
    expect(INVITE_TENANT_LIMIT).toEqual({ capacity: 20, refillPerSecond: 1 / 180 });
  });

  it("APIKEY_ISSUE_TENANT_LIMIT is capacity 20, refilling one token per hour", () => {
    expect(APIKEY_ISSUE_TENANT_LIMIT).toEqual({ capacity: 20, refillPerSecond: 1 / 3600 });
  });

  it("CONNECTOR_ACTION_TENANT_LIMIT is capacity 20, refilling one token every 30 seconds", () => {
    expect(CONNECTOR_ACTION_TENANT_LIMIT).toEqual({ capacity: 20, refillPerSecond: 1 / 30 });
  });

  it("OIDC_CONFIG_TENANT_LIMIT is capacity 20, refilling one token per hour", () => {
    expect(OIDC_CONFIG_TENANT_LIMIT).toEqual({ capacity: 20, refillPerSecond: 1 / 3600 });
  });

  it("LLM_USAGE_EXPORT_TENANT_LIMIT is capacity 5, refilling one token every 60 seconds", () => {
    expect(LLM_USAGE_EXPORT_TENANT_LIMIT).toEqual({ capacity: 5, refillPerSecond: 1 / 60 });
  });
});
