// Unit coverage for ../bootstrap/reranker.ts's buildReranker/wrapReranker/
// warmupReranker (rule-testing rule 1 — new logic, unit test in the same
// change). Extracted so both composition roots (main.ts, wiki-admin-cli.ts)
// share ONE tested wiring/warmup path instead of each hand-rolling the same
// decorator stack or guard-and-log block — see reranker.ts's own docstrings
// for the code-review findings this closes.
//
// wrapReranker's tests use a fake inner Reranker (rule-testing rule 4) and
// assert BEHAVIOR — the concurrency cap actually rejects a call beyond it,
// the cache actually dedups an identical call — rather than reaching into
// BoundedConcurrencyReranker's/MemoizingReranker's private fields, which
// would break on an internal rename with no behavior change (rule-testing
// rule 2; code-review finding, fixed 2026-08-13).

import { describe, expect, it, vi } from "vitest";

import { RerankerCapacityExceededError, type Reranker } from "@knowhow/reranking";

import { buildReranker, warmupReranker, wrapReranker } from "../bootstrap/reranker.js";

function fakeInner(scorePairs: Reranker["scorePairs"]): Reranker {
  return { scorePairs, model: "fake-inner-reranker" };
}

describe("wrapReranker", () => {
  it("threads maxConcurrent through to the BoundedConcurrencyReranker layer", async () => {
    const pendingResolvers: Array<(scores: number[]) => void> = [];
    const scorePairs = vi.fn(() => new Promise<number[]>((resolve) => pendingResolvers.push(resolve)));
    const reranker = wrapReranker(fakeInner(scorePairs), 7);

    // 7 DISTINCT (query, candidates) pairs — MemoizingReranker's own
    // in-flight coalescing would otherwise collapse identical calls into
    // one, masking whether the cap actually threaded through.
    const calls = Array.from({ length: 7 }, (_, i) => reranker.scorePairs(`q${i}`, ["c"]));
    await vi.waitFor(() => {
      if (pendingResolvers.length !== 7) throw new Error("not all slots acquired yet");
    });

    await expect(reranker.scorePairs("q7", ["c"])).rejects.toThrow(RerankerCapacityExceededError);

    pendingResolvers.forEach((resolve) => resolve([1]));
    await Promise.all(calls);
  });

  it("wraps the result in a MemoizingReranker — an identical call is served from cache", async () => {
    const scorePairs = vi.fn(async () => [1, 2, 3]);
    const reranker = wrapReranker(fakeInner(scorePairs));

    await reranker.scorePairs("query", ["a", "b"]);
    await reranker.scorePairs("query", ["a", "b"]);

    expect(scorePairs).toHaveBeenCalledTimes(1);
  });
});

describe("buildReranker", () => {
  it("threads the configured model id through to the underlying XenovaReranker", () => {
    const reranker = buildReranker({ model: "some/reranking-model", maxConcurrent: 4 });

    expect(reranker.model).toBe("some/reranking-model");
  });

  it("falls back to XenovaReranker's/BoundedConcurrencyReranker's own defaults when unset", () => {
    const reranker = buildReranker({});

    // Both decorators expose `model` as a pass-through of the wrapped
    // adapter's own — this just asserts construction succeeds and doesn't
    // throw with an empty config, the same "unset means shipped default"
    // contract every other *.config.ts loader in this app relies on.
    expect(typeof reranker.model).toBe("string");
    expect(reranker.model.length).toBeGreaterThan(0);
  });
});

describe("warmupReranker", () => {
  it("does not call warmup at all when rerankEnabled is false", async () => {
    const warmup = vi.fn(async () => {});
    const reranker = fakeInner(vi.fn()) as Reranker & { warmup: typeof warmup };
    reranker.warmup = warmup;

    await warmupReranker(reranker, false);

    expect(warmup).not.toHaveBeenCalled();
  });

  it("calls warmup when rerankEnabled is true", async () => {
    const warmup = vi.fn(async () => {});
    const reranker = fakeInner(vi.fn()) as Reranker & { warmup: typeof warmup };
    reranker.warmup = warmup;

    await warmupReranker(reranker, true);

    expect(warmup).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejected warmup rather than failing startup", async () => {
    const reranker = fakeInner(vi.fn()) as Reranker & { warmup: () => Promise<void> };
    reranker.warmup = vi.fn(async () => {
      throw new Error("cold-load failed");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(warmupReranker(reranker, true)).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalledWith(
      "reranking: startup warmup failed; will retry lazily on first search",
      expect.any(Error),
    );
    consoleError.mockRestore();
  });

  it("does not throw when the reranker has no warmup method at all", async () => {
    const reranker = fakeInner(vi.fn());

    await expect(warmupReranker(reranker, true)).resolves.toBeUndefined();
  });
});
