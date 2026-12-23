import type { IncomingMessage } from "node:http";

import { describe, expect, it } from "vitest";

import { clientIpFrom } from "./client-ip.js";
import { FailureLimiter } from "./failure-limiter.js";
import { TokenBucketRateLimiter } from "./rate-limiter.js";

describe("TokenBucketRateLimiter (copied shape, S5)", () => {
  it("allows the burst, refuses the next, refills with time, and keeps keys separate", () => {
    let now = 0;
    const l = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);
    expect([l.tryConsume("a"), l.tryConsume("a"), l.tryConsume("a")]).toEqual([true, true, false]);
    expect(l.tryConsume("b")).toBe(true);
    now = 1000;
    expect(l.tryConsume("a")).toBe(true);
    expect(l.tryConsume("a")).toBe(false);
  });

  it("sweeps idle buckets so the map cannot grow without bound", () => {
    let now = 0;
    const l = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now, 1000);
    for (let i = 0; i < 50; i++) l.tryConsume(`k${i}`);
    expect(l.bucketCount).toBe(50);
    now = 10_000;
    l.tryConsume("fresh");
    expect(l.bucketCount).toBe(1);
  });
});

describe("FailureLimiter", () => {
  it("blocks only after the failure burst, never on a read, and recovers with time", () => {
    let now = 0;
    const l = new FailureLimiter({ capacity: 3, refillPerSecond: 1 }, () => now);
    for (let i = 0; i < 10; i++) expect(l.isBlocked("ip")).toBe(false); // reading does not consume
    l.recordFailure("ip");
    l.recordFailure("ip");
    expect(l.isBlocked("ip")).toBe(false);
    l.recordFailure("ip");
    expect(l.isBlocked("ip")).toBe(true);
    expect(l.retryAfterS("ip")).toBe(1);
    expect(l.isBlocked("other")).toBe(false);
    now = 1000;
    expect(l.isBlocked("ip")).toBe(false);
  });

  it("sweeps entries that have fully refilled once the sweep interval passes", () => {
    let now = 0;
    const l = new FailureLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);
    l.recordFailure("old");
    expect(l.size).toBe(1);
    now = 61_000;
    l.recordFailure("new");
    expect(l.size).toBe(1);
    expect(l.isBlocked("old")).toBe(false);
  });

  it("is hard-capped: an attacker rotating addresses cannot grow it past the limit", () => {
    const l = new FailureLimiter({ capacity: 1, refillPerSecond: 1 }, () => 0);
    for (let i = 0; i < 10_050; i++) l.recordFailure(`ip-${i}`);
    expect(l.size).toBeLessThanOrEqual(10_000);
  });
});

const req = (remote: string | undefined, xff?: string | string[]) =>
  ({ socket: { remoteAddress: remote }, headers: xff === undefined ? {} : { "x-forwarded-for": xff } }) as unknown as IncomingMessage;

describe("clientIpFrom (fails closed)", () => {
  it("count 0 uses the socket and never reads X-Forwarded-For", () => {
    expect(clientIpFrom(req("10.0.0.1", "1.2.3.4"), 0)).toBe("10.0.0.1");
    expect(clientIpFrom(req(undefined), 0)).toBe("unknown");
  });
  it("takes the entry the trusted proxy appended, counted from the right", () => {
    expect(clientIpFrom(req("10.0.0.1", "spoof, 203.0.113.9"), 1)).toBe("203.0.113.9");
    expect(clientIpFrom(req("10.0.0.1", "spoof, 203.0.113.9, 10.0.0.2"), 2)).toBe("203.0.113.9");
  });
  it("falls back to the socket when the header is absent or shorter than the proxy count", () => {
    expect(clientIpFrom(req("10.0.0.1"), 1)).toBe("10.0.0.1");
    expect(clientIpFrom(req("10.0.0.1", "1.2.3.4"), 2)).toBe("10.0.0.1");
    expect(clientIpFrom(req("10.0.0.1", " , "), 1)).toBe("10.0.0.1");
  });
});
