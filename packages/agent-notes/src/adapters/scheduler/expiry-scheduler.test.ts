import { describe, expect, it, vi } from "vitest";

import type { ExpireOutcome } from "../../app/expire-stale-notes.js";
import { ExpiryScheduler, type ScheduleExpiryTick } from "./expiry-scheduler.js";

const OK: ExpireOutcome = { outcome: "ok", expired: { private: 0, org: 0, group: 0 }, failed: 0, deferred: false };

function harness(over: { ids?: () => Promise<string[]>; execute?: (t: string) => Promise<ExpireOutcome> } = {}) {
  let fire: (() => void) | undefined;
  const cancel = vi.fn();
  const scheduleTick: ScheduleExpiryTick = (cb, ms) => ((fire = cb), void ms, { cancel });
  const calls: Array<{ tenantId: string; now: string; batch: number }> = [];
  const onTenantError = vi.fn();
  const onListError = vi.fn();
  const s = new ExpiryScheduler({
    intervalMs: 1000,
    batch: 7,
    listActiveTenantIds: over.ids ?? (async () => ["a", "b", "c"]),
    expire: { execute: async (i) => (calls.push(i), over.execute ? over.execute(i.tenantId) : OK) },
    now: () => new Date("2026-01-01T00:00:00Z"),
    scheduleTick,
    onTenantError,
    onListError,
  });
  return { s, calls, cancel, onTenantError, onListError, fire: () => fire?.() };
}

describe("ExpiryScheduler", () => {
  it("runs once per listed tenant with the batch and the clock", async () => {
    const h = harness();
    await h.s.tick();
    expect(h.calls).toEqual(["a", "b", "c"].map((tenantId) => ({ tenantId, now: "2026-01-01T00:00:00.000Z", batch: 7 })));
  });

  it("a tenant error is reported and does not stop the others", async () => {
    const h = harness({ execute: async (t) => { if (t === "b") throw new Error("boom"); return OK; } });
    await h.s.tick();
    expect(h.calls.map((c) => c.tenantId)).toEqual(["a", "b", "c"]);
    expect(h.onTenantError).toHaveBeenCalledWith("b", expect.any(Error));
  });

  it("a failing tenant listing skips the tick and the next tick retries", async () => {
    let fail = true;
    const h = harness({ ids: async () => { if (fail) throw new Error("db"); return ["a"]; } });
    await h.s.tick();
    expect(h.onListError).toHaveBeenCalledOnce();
    expect(h.calls).toHaveLength(0);
    fail = false;
    await h.s.tick();
    expect(h.calls).toHaveLength(1);
  });

  it("never overlaps: a tick during a running tick is skipped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({ ids: async () => ["a"], execute: async () => (await gate, OK) });
    const first = h.s.tick();
    await h.s.tick();
    release();
    await first;
    expect(h.calls).toHaveLength(1);
  });

  it("start is idempotent and fires a tick via the injected timer; stop cancels and is idempotent", async () => {
    const h = harness({ ids: async () => ["a"] });
    h.s.start();
    h.s.start();
    h.fire();
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    h.s.stop();
    h.s.stop();
    expect(h.cancel).toHaveBeenCalledOnce();
  });
});

describe("ExpiryScheduler observability", () => {
  const build = (over: { ids?: () => Promise<string[]>; execute?: (t: string) => Promise<ExpireOutcome> } = {}) => {
    const events: string[] = [];
    const logs: { event: string; fields: Record<string, unknown> }[] = [];
    let ms = 0;
    const s = new ExpiryScheduler({
      intervalMs: 1000,
      batch: 5,
      listActiveTenantIds: over.ids ?? (async () => ["a", "b"]),
      expire: { execute: async (i) => (over.execute ? over.execute(i.tenantId) : OK) },
      now: () => new Date(1_700_000_000_500),
      clock: () => (ms += 250),
      metrics: {
        expiryTick: (o) => void events.push(`tick:${o}`),
        expiryTickError: (w) => void events.push(`tickError:${w}`),
        expiryLastTick: (t) => void events.push(`last:${t}`),
      },
      logger: { info: (event, fields) => void logs.push({ event, fields }), warn: () => undefined },
    });
    return { s, events, logs };
  };

  it("an ok tick counts ok, sets the heartbeat, and logs one summary (not per note)", async () => {
    const h = build({
      execute: async (t) => (t === "a" ? { ...OK, expired: { private: 2, org: 1, group: 0 } } : { ...OK, failed: 1, deferred: true, deferredReason: "batch_cap" }),
    });
    await h.s.tick();
    expect(h.events).toEqual(["tick:ok", "last:1700000000"]);
    expect(h.logs).toEqual([{ event: "agent_notes.expire_tick", fields: { tenants: 2, expired_total: 3, failed_total: 1, deferred_tenants: 1, duration_ms: 250 } }]);
  });

  it("a failed listing counts list_failed and a list tick error, and still sets the heartbeat", async () => {
    const h = build({ ids: async () => Promise.reject(new Error("db")) });
    await h.s.tick();
    expect(h.events).toEqual(["tickError:list", "tick:list_failed", "last:1700000000"]);
    expect(h.logs).toEqual([]);
  });

  it("a thrown sweep counts a tenant tick error and the tick is still ok", async () => {
    const h = build({ execute: async () => Promise.reject(new Error("boom")) });
    await h.s.tick();
    expect(h.events).toEqual(["tickError:tenant", "tickError:tenant", "tick:ok", "last:1700000000"]);
  });

  it("an overlapping tick counts skipped_overlap and does not touch the heartbeat", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = build({ ids: async () => ["a"], execute: async () => (await gate, OK) });
    const first = h.s.tick();
    await h.s.tick();
    expect(h.events).toEqual(["tick:skipped_overlap"]);
    release();
    await first;
    expect(h.events).toEqual(["tick:skipped_overlap", "tick:ok", "last:1700000000"]);
  });
});
