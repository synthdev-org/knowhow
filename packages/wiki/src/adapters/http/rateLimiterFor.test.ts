// Unit test for wiki-http-server.ts's `rateLimiterFor` pure function
// (docs/plans/plan-complete-wiki.md Phase 3) — the actual isolation
// guarantee this phase's Acceptance criterion depends on: the answer path
// routes to the answer limiter, every other path routes to the existing
// one.
import { describe, expect, it } from "vitest";

import { rateLimiterFor } from "./wiki-http-server.js";
import type { RateLimiter } from "./ports.js";

const DEFAULT_LIMITER: RateLimiter = { tryConsume: () => true };
const ANSWER_LIMITER: RateLimiter = { tryConsume: () => true };
const LIMITERS = { default: DEFAULT_LIMITER, answer: ANSWER_LIMITER };

describe("rateLimiterFor", () => {
  it("routes POST /wiki/api/answer to the answer-specific bucket", () => {
    expect(rateLimiterFor("/wiki/api/answer", LIMITERS)).toBe(ANSWER_LIMITER);
  });

  it("routes GET /wiki/ask (the same underlying WikiContent.answer call) to the answer-specific bucket too", () => {
    expect(rateLimiterFor("/wiki/ask", LIMITERS)).toBe(ANSWER_LIMITER);
  });

  it("routes every other /wiki/* path to the existing default bucket, unchanged", () => {
    expect(rateLimiterFor("/wiki/api/page/hello", LIMITERS)).toBe(DEFAULT_LIMITER);
    expect(rateLimiterFor("/wiki/api/structure", LIMITERS)).toBe(DEFAULT_LIMITER);
    expect(rateLimiterFor("/wiki/api/search", LIMITERS)).toBe(DEFAULT_LIMITER);
    expect(rateLimiterFor("/wiki/search", LIMITERS)).toBe(DEFAULT_LIMITER);
    expect(rateLimiterFor("/wiki/page/hello", LIMITERS)).toBe(DEFAULT_LIMITER);
    expect(rateLimiterFor("/wiki/structure", LIMITERS)).toBe(DEFAULT_LIMITER);
    expect(rateLimiterFor("/wiki", LIMITERS)).toBe(DEFAULT_LIMITER);
  });
});
