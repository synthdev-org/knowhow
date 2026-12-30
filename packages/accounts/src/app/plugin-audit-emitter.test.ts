import type { AuditEvent } from "@knowhow/tier1-ports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginAuditEmitter } from "./plugin-audit-emitter.js";

const event = (n = 0): AuditEvent => ({
  schemaVersion: 1, eventId: `e${n}`, occurredAt: "2026-01-01T00:00:00.000Z", tenantId: "t1", actor: { userId: "u1", role: "admin" },
  action: "POST /x", outcome: "success", status: 200, targetIds: [],
});

function setup(record: (input: { tenantId: string; events: AuditEvent[] }) => Promise<{ ok: true } | { ok: false; reason: "unavailable" }>, extra: { maxInFlight?: number } = {}) {
  const counts: string[] = [];
  const emitter = new PluginAuditEmitter({ sink: { record }, counter: { add: (_n, a) => void counts.push(a?.outcome ?? "") }, warn: () => undefined, ...extra });
  return { emitter, counts };
}

describe("PluginAuditEmitter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns synchronously and hands the sink exactly one event with its tenant", async () => {
    const record = vi.fn(() => Promise.resolve({ ok: true as const }));
    const { emitter, counts } = setup(record);

    expect(emitter.emit(event())).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);

    expect(record).toHaveBeenCalledWith({ tenantId: "t1", events: [event()] });
    expect(counts).toEqual(["sent"]);
  });

  it("counts a rejection, a synchronous throw and ok:false as failed, and never throws", async () => {
    for (const record of [() => Promise.reject(new Error("boom")), () => { throw new Error("sync"); }, () => Promise.resolve({ ok: false as const, reason: "unavailable" as const })]) {
      const { emitter, counts } = setup(record as never);

      expect(() => emitter.emit(event())).not.toThrow();
      await vi.advanceTimersByTimeAsync(0);

      expect(counts).toEqual(["failed"]);
    }
  });

  it("counts a hang as timeout once after 3 s, even if it settles later", async () => {
    let settle!: (v: { ok: true }) => void;
    const { emitter, counts } = setup(() => new Promise((r) => (settle = r)));

    emitter.emit(event());
    await vi.advanceTimersByTimeAsync(2999);
    expect(counts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    settle({ ok: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(counts).toEqual(["timeout"]);
  });

  it("drops the 33rd concurrent call and keeps the slot of a timed-out call until it settles", async () => {
    const settles: ((v: { ok: true }) => void)[] = [];
    const record = vi.fn(() => new Promise<{ ok: true }>((r) => settles.push(r)));
    const { emitter, counts } = setup(record);

    for (let i = 0; i < 32; i++) emitter.emit(event(i));
    emitter.emit(event(32));
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(32);
    expect(counts).toEqual(["dropped"]);

    // All 32 hit the budget; the slots are still held because the plugin never settled.
    await vi.advanceTimersByTimeAsync(3000);
    emitter.emit(event(33));
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(32);

    settles[0]!({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    emitter.emit(event(34));
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(33);
  });

  it("never throws for an event it cannot read, counts it failed and keeps no slot", async () => {
    const record = vi.fn(() => Promise.resolve({ ok: true as const }));
    const { emitter, counts } = setup(record, { maxInFlight: 1 });
    const unreadable = { get tenantId(): string { throw new Error("hostile getter"); } } as unknown as AuditEvent;

    expect(() => emitter.emit(unreadable)).not.toThrow();
    emitter.emit(event());
    await vi.advanceTimersByTimeAsync(0);

    expect(counts).toEqual(["failed", "sent"]);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("survives a broken counter", async () => {
    const emitter = new PluginAuditEmitter({ sink: { record: () => Promise.resolve({ ok: true }) }, counter: { add: () => { throw new Error("meter"); } }, warn: () => undefined });

    expect(() => emitter.emit(event())).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("warns with the tenant for each failing outcome, at most once a minute per outcome, and reports how many it held back", async () => {
    const warns: Record<string, unknown>[] = [];
    const emitter = new PluginAuditEmitter({
      sink: { record: () => Promise.reject(new Error("event-content-leak")) }, warn: (_m, f) => void warns.push(f),
    });

    for (let i = 0; i < 3; i++) emitter.emit(event(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(warns).toEqual([{ outcome: "failed", tenantId: "t1", suppressed: 0, error: "Error" }]);

    await vi.advanceTimersByTimeAsync(60_000);
    emitter.emit(event(9));
    await vi.advanceTimersByTimeAsync(0);
    expect(warns[1]).toMatchObject({ outcome: "failed", suppressed: 2 });
    expect(JSON.stringify(warns)).not.toContain("event-content-leak");
  });

  it("warns for ok:false, timeout and dropped, each with the tenant", async () => {
    const warns: Record<string, unknown>[] = [];
    const settles: ((v: { ok: false; reason: "unavailable" }) => void)[] = [];
    const emitter = new PluginAuditEmitter({
      sink: { record: () => new Promise((r) => settles.push(r as never)) }, maxInFlight: 1, budgetMs: 100, warn: (_m, f) => void warns.push(f),
    });

    emitter.emit(event(1));
    emitter.emit(event(2));
    await vi.advanceTimersByTimeAsync(100);
    settles[0]!({ ok: false, reason: "unavailable" });
    await vi.advanceTimersByTimeAsync(0);

    expect(warns.map((w) => [w.outcome, w.tenantId])).toEqual([["dropped", "t1"], ["timeout", "t1"], ["failed", "t1"]]);
  });

  it("survives a throwing warn", async () => {
    const emitter = new PluginAuditEmitter({ sink: { record: () => Promise.reject(new Error("x")) }, warn: () => { throw new Error("log"); } });

    expect(() => emitter.emit(event())).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
  });
});
