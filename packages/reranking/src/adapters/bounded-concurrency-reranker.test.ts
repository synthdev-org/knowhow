// Unit tests for BoundedConcurrencyReranker (docs/rules/rule-testing.md rule
// 1 — new logic, unit test in the same change), moved here from search/app's
// Search class (docs/plans/plan-cross-encoder-reranking.md Phase 3/4 —
// architecture rule 14/red-flags: the cap belongs to the shared resource,
// not each consumer). Fakes only at the port (rule-testing rule 4) — `inner`
// is a fake `Reranker`, never a real XenovaReranker.

import { describe, expect, it, vi } from "vitest";

import { RerankerCapacityExceededError } from "../domain/reranker-capacity-exceeded-error.js";
import type { Reranker } from "../domain/reranker.js";
import { BoundedConcurrencyReranker, DEFAULT_MAX_CONCURRENT } from "./bounded-concurrency-reranker.js";

function fakeInner(scorePairs: Reranker["scorePairs"]): Reranker {
  return { scorePairs, model: "fake-inner-reranker" };
}

describe("BoundedConcurrencyReranker", () => {
  it("exposes the wrapped reranker's model id", () => {
    const reranker = new BoundedConcurrencyReranker(fakeInner(vi.fn()));
    expect(reranker.model).toBe("fake-inner-reranker");
  });

  it("delegates scorePairs to the inner reranker and returns its result", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs));

    const result = await reranker.scorePairs("query", ["a", "b", "c"]);

    expect(result).toEqual([1, 2, 3]);
    expect(scorePairs).toHaveBeenCalledWith("query", ["a", "b", "c"], undefined);
  });

  it("defaults maxConcurrent to DEFAULT_MAX_CONCURRENT when not passed", async () => {
    const pendingResolvers: Array<(scores: number[]) => void> = [];
    const scorePairs = vi.fn(() => new Promise<number[]>((resolve) => pendingResolvers.push(resolve)));
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs));

    const calls = Array.from({ length: DEFAULT_MAX_CONCURRENT }, () => reranker.scorePairs("q", ["c"]));
    await vi.waitFor(() => {
      if (pendingResolvers.length !== DEFAULT_MAX_CONCURRENT) throw new Error("not all slots acquired yet");
    });

    await expect(reranker.scorePairs("q", ["c"])).rejects.toThrow(RerankerCapacityExceededError);

    pendingResolvers.forEach((resolve) => resolve([1]));
    await Promise.all(calls);
  });

  it("rejects immediately (never queues) once maxConcurrent calls are in flight", async () => {
    const pendingResolvers: Array<(scores: number[]) => void> = [];
    const scorePairs = vi.fn(() => new Promise<number[]>((resolve) => pendingResolvers.push(resolve)));
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs), 2);

    const call1 = reranker.scorePairs("q1", ["c"]);
    const call2 = reranker.scorePairs("q2", ["c"]);
    await vi.waitFor(() => {
      if (pendingResolvers.length !== 2) throw new Error("both slots not yet acquired");
    });

    // A third call, issued while both slots are held, must reject WITHOUT
    // ever waiting on call1/call2's pending resolvers.
    await expect(reranker.scorePairs("q3", ["c"])).rejects.toThrow(RerankerCapacityExceededError);
    expect(scorePairs).toHaveBeenCalledTimes(2); // never a 3rd inner call

    pendingResolvers.forEach((resolve) => resolve([1]));
    await Promise.all([call1, call2]);
  });

  it("releases the slot after a successful call, allowing a new call to proceed", async () => {
    const scorePairs = vi.fn(async () => [1]);
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs), 1);

    await reranker.scorePairs("q1", ["c"]);
    await expect(reranker.scorePairs("q2", ["c"])).resolves.toEqual([1]);
  });

  it("releases the slot after the inner call throws", async () => {
    const scorePairs = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue([1]);
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs), 1);

    await expect(reranker.scorePairs("q1", ["c"])).rejects.toThrow("boom");
    await expect(reranker.scorePairs("q2", ["c"])).resolves.toEqual([1]);
  });

  // Code-review finding, fixed 2026-08-13: forwarding is this class's whole
  // contribution to cooperative cancellation — actually noticing/acting on
  // the signal is an aborter-aware adapter's job (XenovaReranker), not
  // this decorator's.
  it("forwards the AbortSignal through to the inner reranker unchanged", async () => {
    const scorePairs = vi.fn(async () => [1]);
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs));
    const controller = new AbortController();

    await reranker.scorePairs("q", ["c"], controller.signal);

    expect(scorePairs).toHaveBeenCalledWith("q", ["c"], controller.signal);
  });

  it("only releases the slot once the inner call actually settles — a caller abandoning the promise early does not free it", async () => {
    let resolveInner!: (scores: number[]) => void;
    const scorePairs = vi
      .fn<() => Promise<number[]>>()
      .mockImplementationOnce(
        () =>
          new Promise<number[]>((resolve) => {
            resolveInner = resolve;
          }),
      )
      .mockResolvedValue([1]);
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs), 1);

    const firstCall = reranker.scorePairs("q1", ["c"]);
    // Simulate a caller (e.g. search/app's withTimeout) giving up on
    // waiting for `firstCall` without cancelling it — the inner promise is
    // still unsettled, so the slot must still be held.
    await expect(reranker.scorePairs("q2", ["c"])).rejects.toThrow(RerankerCapacityExceededError);

    resolveInner([1]);
    await firstCall;

    await expect(reranker.scorePairs("q3", ["c"])).resolves.toEqual([1]);
  });

  it("rejects construction with maxConcurrent=0 rather than permanently rejecting every call", () => {
    expect(() => new BoundedConcurrencyReranker(fakeInner(vi.fn()), 0)).toThrow(
      /maxConcurrent must be a positive integer, got 0/,
    );
  });

  it("rejects construction with a negative maxConcurrent", () => {
    expect(() => new BoundedConcurrencyReranker(fakeInner(vi.fn()), -1)).toThrow(/maxConcurrent must be a positive integer/);
  });

  it("rejects construction with a non-integer maxConcurrent", () => {
    expect(() => new BoundedConcurrencyReranker(fakeInner(vi.fn()), 1.5)).toThrow(/maxConcurrent must be a positive integer/);
  });

  describe("warmup", () => {
    it("forwards to the inner reranker's warmup when present", async () => {
      const warmup = vi.fn(async () => {});
      const reranker = new BoundedConcurrencyReranker({ scorePairs: vi.fn(), model: "m", warmup });

      await reranker.warmup();

      expect(warmup).toHaveBeenCalledTimes(1);
    });

    it("is a no-op when the inner reranker has no warmup", async () => {
      const reranker = new BoundedConcurrencyReranker(fakeInner(vi.fn()));

      await expect(reranker.warmup()).resolves.toBeUndefined();
    });
  });

  it("RerankerCapacityExceededError names the configured cap in its message", async () => {
    const scorePairs = vi.fn(() => new Promise<number[]>(() => {}));
    const reranker = new BoundedConcurrencyReranker(fakeInner(scorePairs), 3);

    reranker.scorePairs("q1", ["c"]);
    reranker.scorePairs("q2", ["c"]);
    reranker.scorePairs("q3", ["c"]);
    await vi.waitFor(() => {
      if (scorePairs.mock.calls.length !== 3) throw new Error("not all slots acquired yet");
    });

    await expect(reranker.scorePairs("q4", ["c"])).rejects.toThrow(/3 scorePairs call\(s\) already in flight/);
  });
});
