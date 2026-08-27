// Unit tests for MemoizingReranker (docs/rules/rule-testing.md rule 1 — new
// logic, unit test in the same change). Fakes only at the port (rule-testing
// rule 4) — `inner` is a fake `Reranker`, never a real XenovaReranker. Uses
// vitest's fake timers for TTL expiry (rule-testing rule 6 — no sleep-based
// waits).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Reranker } from "../domain/reranker.js";
import { DEFAULT_MAX_ENTRIES, DEFAULT_TTL_MS, MemoizingReranker } from "./memoizing-reranker.js";

function fakeInner(scorePairs: Reranker["scorePairs"]): Reranker {
  return { scorePairs, model: "fake-inner-reranker" };
}

describe("MemoizingReranker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes the wrapped reranker's model id", () => {
    const reranker = new MemoizingReranker(fakeInner(vi.fn()));
    expect(reranker.model).toBe("fake-inner-reranker");
  });

  it("calls the inner reranker on the first call and returns its result", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    const result = await reranker.scorePairs("query", ["a", "b", "c"]);

    expect(result).toEqual([1, 2, 3]);
    expect(scorePairs).toHaveBeenCalledTimes(1);
  });

  it("returns a cached result without calling the inner reranker again for an identical (query, candidates) call", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    const first = await reranker.scorePairs("query", ["a", "b", "c"]);
    const second = await reranker.scorePairs("query", ["a", "b", "c"]);

    expect(second).toEqual(first);
    expect(scorePairs).toHaveBeenCalledTimes(1);
  });

  it("returns a fresh array each time — mutating a returned result never corrupts the cache", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    const first = await reranker.scorePairs("query", ["a", "b", "c"]);
    first[0] = 999;
    const second = await reranker.scorePairs("query", ["a", "b", "c"]);

    expect(second).toEqual([1, 2, 3]);
  });

  it("calls the inner reranker again for a different candidate set", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    await reranker.scorePairs("query", ["a", "b", "c"]);
    await reranker.scorePairs("query", ["a", "b", "d"]);

    expect(scorePairs).toHaveBeenCalledTimes(2);
  });

  it("calls the inner reranker again for a different query over the same candidates", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    await reranker.scorePairs("query one", ["a", "b", "c"]);
    await reranker.scorePairs("query two", ["a", "b", "c"]);

    expect(scorePairs).toHaveBeenCalledTimes(2);
  });

  it("treats candidate order as significant — scorePairs' contract is order-sensitive", async () => {
    const scorePairs = vi.fn(async () => [1, 2]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    await reranker.scorePairs("query", ["a", "b"]);
    await reranker.scorePairs("query", ["b", "a"]);

    expect(scorePairs).toHaveBeenCalledTimes(2);
  });

  it("still produces a cache hit for a large candidate window", async () => {
    const candidates = Array.from({ length: 20 }, (_, i) => `candidate-${i}`);
    const scorePairs = vi.fn(async () => candidates.map((_, i) => i));
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    await reranker.scorePairs("query", candidates);
    await reranker.scorePairs("query", [...candidates]);

    expect(scorePairs).toHaveBeenCalledTimes(1);
  });

  it("does not collide two different candidate-array splits onto the same cache key", async () => {
    // Regression test: a plain delimiter-joined cache key previously hashed
    // ["x y", "z"] and ["x", "y z"] to the identical digest (both joined to
    // "x y z"), silently serving one split's cached scores for the other's
    // request (code-review finding, fixed 2026-08-13).
    const scorePairs = vi.fn(async () => [1, 2]);
    const reranker = new MemoizingReranker(fakeInner(scorePairs));

    await reranker.scorePairs("q", ["x y", "z"]);
    await reranker.scorePairs("q", ["x", "y z"]);

    expect(scorePairs).toHaveBeenCalledTimes(2);
  });

  // Code-review finding, fixed 2026-08-13.
  describe("AbortSignal forwarding", () => {
    it("forwards the originating caller's signal to the inner reranker", async () => {
      const scorePairs = vi.fn(async () => [1]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs));
      const controller = new AbortController();

      await reranker.scorePairs("query", ["a"], controller.signal);

      expect(scorePairs).toHaveBeenCalledWith("query", ["a"], controller.signal);
    });

    it("does not forward a coalescing rider's own signal — only the originating call's signal reaches the inner reranker", async () => {
      let resolveInner!: (scores: number[]) => void;
      const scorePairs = vi.fn(() => new Promise<number[]>((resolve) => (resolveInner = resolve)));
      const reranker = new MemoizingReranker(fakeInner(scorePairs));
      const originatingSignal = new AbortController().signal;
      const riderSignal = new AbortController().signal;

      const originating = reranker.scorePairs("query", ["a", "b", "c"], originatingSignal);
      const rider = reranker.scorePairs("query", ["a", "b", "c"], riderSignal);

      expect(scorePairs).toHaveBeenCalledTimes(1);
      expect(scorePairs).toHaveBeenCalledWith("query", ["a", "b", "c"], originatingSignal);

      resolveInner([1, 2, 3]);
      await Promise.all([originating, rider]);
    });
  });

  describe("in-flight call coalescing", () => {
    it("coalesces concurrent identical calls into a single inner call", async () => {
      const scorePairs = vi.fn(async () => [1, 2, 3]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs));

      // Fired back-to-back with no await between them, so both are in
      // flight before either has a chance to populate the cache.
      const [firstResult, secondResult] = await Promise.all([
        reranker.scorePairs("query", ["a", "b", "c"]),
        reranker.scorePairs("query", ["a", "b", "c"]),
      ]);

      expect(firstResult).toEqual([1, 2, 3]);
      expect(secondResult).toEqual([1, 2, 3]);
      expect(scorePairs).toHaveBeenCalledTimes(1);
    });

    it("returns independent arrays to each coalesced caller — mutating one never corrupts another", async () => {
      const scorePairs = vi.fn(async () => [1, 2, 3]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs));

      const [first, second] = await Promise.all([
        reranker.scorePairs("query", ["a", "b", "c"]),
        reranker.scorePairs("query", ["a", "b", "c"]),
      ]);
      first[0] = 999;

      expect(second).toEqual([1, 2, 3]);
    });

    it("starts a fresh inner call once the prior in-flight call has settled", async () => {
      const scorePairs = vi.fn(async () => [1, 2, 3]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs), DEFAULT_MAX_ENTRIES, 0);

      await reranker.scorePairs("query", ["a", "b", "c"]);
      await reranker.scorePairs("query", ["a", "b", "c"]);

      // ttlMs of 0 means the first result is already expired by the time the
      // second call checks the cache, so this asserts the in-flight entry
      // itself was cleaned up after settling (not left stuck forever) rather
      // than coalescing being tested here.
      expect(scorePairs).toHaveBeenCalledTimes(2);
    });
  });

  describe("TTL expiry", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("calls the inner reranker again once a cached entry's TTL has elapsed", async () => {
      const scorePairs = vi.fn(async () => [1, 2, 3]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs), DEFAULT_MAX_ENTRIES, 1000);

      await reranker.scorePairs("query", ["a", "b", "c"]);
      vi.advanceTimersByTime(1001);
      await reranker.scorePairs("query", ["a", "b", "c"]);

      expect(scorePairs).toHaveBeenCalledTimes(2);
    });

    it("still serves from cache just before the TTL elapses", async () => {
      const scorePairs = vi.fn(async () => [1, 2, 3]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs), DEFAULT_MAX_ENTRIES, 1000);

      await reranker.scorePairs("query", ["a", "b", "c"]);
      vi.advanceTimersByTime(999);
      await reranker.scorePairs("query", ["a", "b", "c"]);

      expect(scorePairs).toHaveBeenCalledTimes(1);
    });

    it("defaults to DEFAULT_TTL_MS when no ttl is passed", async () => {
      const scorePairs = vi.fn(async () => [1]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs));

      await reranker.scorePairs("query", ["a"]);
      vi.advanceTimersByTime(DEFAULT_TTL_MS + 1);
      await reranker.scorePairs("query", ["a"]);

      expect(scorePairs).toHaveBeenCalledTimes(2);
    });
  });

  describe("warmup", () => {
    it("forwards to the inner reranker's warmup when present", async () => {
      const warmup = vi.fn(async () => {});
      const reranker = new MemoizingReranker({ scorePairs: vi.fn(), model: "m", warmup });

      await reranker.warmup();

      expect(warmup).toHaveBeenCalledTimes(1);
    });

    it("is a no-op when the inner reranker has no warmup", async () => {
      const reranker = new MemoizingReranker(fakeInner(vi.fn()));

      await expect(reranker.warmup()).resolves.toBeUndefined();
    });
  });

  describe("bounded LRU eviction", () => {
    it("evicts the least-recently-used entry once maxEntries is exceeded", async () => {
      const scorePairs = vi.fn(async (query: string) => [query.length]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs), 2);

      await reranker.scorePairs("q1", ["a"]);
      await reranker.scorePairs("q2", ["a"]);
      await reranker.scorePairs("q3", ["a"]); // evicts q1 (least recently used)

      await reranker.scorePairs("q1", ["a"]);
      expect(scorePairs).toHaveBeenCalledTimes(4); // q1 recomputed — it was evicted

      scorePairs.mockClear();
      await reranker.scorePairs("q3", ["a"]);
      expect(scorePairs).not.toHaveBeenCalled(); // q3 still cached
    });

    it("a cache hit refreshes recency, protecting it from eviction ahead of an untouched older entry", async () => {
      const scorePairs = vi.fn(async (query: string) => [query.length]);
      const reranker = new MemoizingReranker(fakeInner(scorePairs), 2);

      await reranker.scorePairs("q1", ["a"]);
      await reranker.scorePairs("q2", ["a"]);
      await reranker.scorePairs("q1", ["a"]); // touch q1 — now more recent than q2
      await reranker.scorePairs("q3", ["a"]); // must evict q2, not q1

      scorePairs.mockClear();
      await reranker.scorePairs("q1", ["a"]);
      expect(scorePairs).not.toHaveBeenCalled(); // q1 still cached
    });
  });
});
