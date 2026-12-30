import { describe, expect, it } from "vitest";

import { MAX_PER_DAY, MAX_PER_SESSION, MAX_QUEUE, TTL_MS, admit, captureKey, emptyQueue, sweepExpired, type QueueFile } from "./proposal.js";

const T0 = Date.UTC(2026, 11, 29, 9, 0, 0);
let n = 0;
const ids = (): (() => string) => {
  n = 0;
  return () => (n++).toString(16).padStart(8, "0");
};
const cand = (i: number, session?: string) => ({ title: `t${i}`, body: `b${i}`, ...(session && { session }) });

function fill(count: number, startAt = T0, session?: string): QueueFile {
  let q = emptyQueue();
  const newId = ids();
  for (let i = 0; i < count; i++) q = admit(q, cand(i, session), startAt + i, newId).queue;
  return q;
}

describe("admit", () => {
  it("queues a new candidate with an id and timestamp", () => {
    const r = admit(emptyQueue(), cand(1), T0, ids());
    expect(r.outcome).toEqual({ status: "queued", id: "00000000", evicted: 0 });
    expect(r.queue.items[0]).toMatchObject({ title: "t1", createdAt: T0 });
  });

  it("returns the existing id for identical text instead of queueing twice", () => {
    const first = admit(emptyQueue(), cand(1), T0, ids());
    const second = admit(first.queue, cand(1), T0 + 1, ids());
    expect(second.outcome).toEqual({ status: "duplicate", id: "00000000" });
    expect(second.queue.items).toHaveLength(1);
  });

  it("re-draws the id on a collision", () => {
    const first = admit(emptyQueue(), cand(1), T0, () => "aaaaaaaa");
    const seq = ["aaaaaaaa", "bbbbbbbb"];
    const second = admit(first.queue, cand(2), T0 + 1, () => seq.shift()!);
    expect(second.outcome).toMatchObject({ status: "queued", id: "bbbbbbbb" });
  });

  it("refuses when the id source only collides", () => {
    const first = admit(emptyQueue(), cand(1), T0, () => "aaaaaaaa");
    expect(admit(first.queue, cand(2), T0 + 1, () => "aaaaaaaa").outcome.status).not.toBe("queued");
  });

  it("evicts the oldest item beyond the queue cap", () => {
    const day = 24 * 3600_000;
    let q = emptyQueue();
    const newId = ids();
    // spread over days so the per-day cap does not interfere
    for (let i = 0; i < MAX_QUEUE; i++) q = admit(q, cand(i), T0 + i * 1000 + Math.floor(i / MAX_PER_DAY) * day, newId).queue;
    expect(q.items).toHaveLength(MAX_QUEUE);
    const r = admit(q, cand(99), T0 + 5 * day, newId);
    expect(r.outcome).toMatchObject({ status: "queued", evicted: 1 });
    expect(r.queue.items).toHaveLength(MAX_QUEUE);
    expect(r.queue.items.some((p) => p.title === "t0")).toBe(false);
  });

  it("stops after the per-session cap", () => {
    const q = fill(MAX_PER_SESSION, T0, "s1");
    expect(admit(q, cand(50, "s1"), T0 + 100, ids()).outcome).toEqual({ status: "session_cap" });
    expect(admit(q, cand(51, "s2"), T0 + 100, ids()).outcome.status).toBe("queued");
  });

  it("stops after the per-day cap even when items were rejected, and resets the next UTC day", () => {
    const q = fill(MAX_PER_DAY);
    const rejectedAll: QueueFile = { ...q, items: [] };
    expect(admit(rejectedAll, cand(70), T0 + 5000, ids()).outcome).toEqual({ status: "day_cap" });
    expect(admit(rejectedAll, cand(70), T0 + 24 * 3600_000, ids()).outcome.status).toBe("queued");
  });
});

describe("sweepExpired", () => {
  it("deletes items older than 14 days and keeps the rest", () => {
    const q = fill(2);
    expect(sweepExpired(q, T0 + TTL_MS - 10).items).toHaveLength(2);
    expect(sweepExpired(q, T0 + TTL_MS).items).toHaveLength(1);
    expect(sweepExpired(q, T0 + TTL_MS + 1).items).toHaveLength(0);
  });
});

describe("captureKey", () => {
  it("prefixes capture/ and fits the note-key grammar", () => {
    expect(captureKey({ id: "0a1b2c3d", title: "Retries stop after 5 attempts!" })).toBe("capture/retries-stop-after-5-attempts-0a1b2c3d");
    expect(captureKey({ id: "0a1b2c3d", title: "???" })).toBe("capture/0a1b2c3d");
    expect(captureKey({ id: "0a1b2c3d", title: "x".repeat(300) })).toMatch(/^[a-z0-9][a-z0-9._/-]{0,199}$/);
  });
});
