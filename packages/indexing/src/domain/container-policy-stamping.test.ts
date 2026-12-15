import { describe, expect, it } from "vitest";

import { runStampBatches, stampDocumentsInBatches, type DocumentStampStore } from "./container-policy-stamping.js";

const REQ = { tenantId: "t", source: "code", containerKey: "chaptered", llmEnrichment: false };

// Fake store: `remaining` unstamped rows; each batch stamps min(limit, remaining).
// `failOnCall` (1-based) throws once, simulating a partial failure.
function fakeStore(remaining: number, failOnCall?: number) {
  const calls: number[] = [];
  const store: DocumentStampStore = {
    async stampBatch({ limit }) {
      calls.push(limit);
      if (calls.length === failOnCall) {
        throw new Error("boom");
      }
      const n = Math.min(limit, remaining);
      remaining -= n;
      return n;
    },
  };
  return { store, calls, left: () => remaining };
}

describe("stampDocumentsInBatches", () => {
  it("stamps 5 rows in batches of 2 and terminates with nothing pending", async () => {
    const f = fakeStore(5);
    expect(await stampDocumentsInBatches(f.store, REQ, 2)).toEqual({ stampsPending: false });
    expect(f.left()).toBe(0);
    expect(f.calls).toEqual([2, 2, 2]);
  });

  it("terminates with one empty probe when the row count is an exact batch multiple", async () => {
    const f = fakeStore(4);
    await stampDocumentsInBatches(f.store, REQ, 2);
    expect(f.calls).toHaveLength(3);
    expect(f.left()).toBe(0);
  });

  it("makes a single call when no rows match", async () => {
    const f = fakeStore(0);
    expect(await stampDocumentsInBatches(f.store, REQ, 2)).toEqual({ stampsPending: false });
    expect(f.calls).toHaveLength(1);
  });

  it("reports stampsPending, reports the error, and keeps earlier progress when a batch fails", async () => {
    const f = fakeStore(5, 2);
    const errors: unknown[] = [];
    expect(await stampDocumentsInBatches(f.store, REQ, 2, (e) => errors.push(e))).toEqual({ stampsPending: true });
    expect(f.left()).toBe(3);
    expect(errors).toHaveLength(1);
  });

  it("resumes after a partial failure: a second run finishes the remaining rows", async () => {
    const f = fakeStore(5, 2);
    await stampDocumentsInBatches(f.store, REQ, 2);
    expect(await stampDocumentsInBatches(f.store, REQ, 2)).toEqual({ stampsPending: false });
    expect(f.left()).toBe(0);
  });
});

describe("runStampBatches", () => {
  it("loops until a short batch and reports stampsPending on a thrown batch", async () => {
    const sizes = [2, 2, 1];
    expect(await runStampBatches(async () => sizes.shift()!, 2)).toEqual({ stampsPending: false });
    expect(sizes).toEqual([]);
    const errors: unknown[] = [];
    expect(await runStampBatches(async () => { throw new Error("x"); }, 2, (e) => errors.push(e))).toEqual({ stampsPending: true });
    expect(errors).toHaveLength(1);
  });
});

describe("stamping wall-clock budget (review pass 3 #2)", () => {
  // Each batch advances the injected clock by 3000ms.
  function clocked(remaining: number) {
    let t = 0;
    const f = fakeStore(remaining);
    const store: DocumentStampStore = { stampBatch: async (r) => { t += 3000; return f.store.stampBatch(r); } };
    return { store, f, now: () => t };
  }

  it("stops after the budget is spent, reports stampsPending, and a re-run resumes to completion", async () => {
    const c = clocked(20);
    const budget = { budgetMs: 8000, now: c.now };
    expect(await stampDocumentsInBatches(c.store, REQ, 2, () => {}, budget)).toEqual({ stampsPending: true });
    expect(c.f.calls).toHaveLength(3); // 3 x 3000ms >= 8000ms
    expect(c.f.left()).toBe(14);

    for (let i = 0; i < 10 && c.f.left() > 0; i++) await stampDocumentsInBatches(c.store, REQ, 2, () => {}, budget);
    expect(c.f.left()).toBe(0);
  });

  it("does not report pending when the work finishes inside the budget, even on the batch that crosses it", async () => {
    const c = clocked(5);
    expect(await stampDocumentsInBatches(c.store, REQ, 2, () => {}, { budgetMs: 8000, now: c.now })).toEqual({ stampsPending: false });
  });
});

describe("runStampBatches without an error callback", () => {
  it("still reports stampsPending when a batch throws", async () => {
    expect(await runStampBatches(async () => Promise.reject(new Error("boom")), 2)).toEqual({ stampsPending: true });
  });
});
