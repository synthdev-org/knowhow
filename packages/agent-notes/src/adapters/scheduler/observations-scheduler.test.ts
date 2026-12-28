import { describe, expect, it, vi } from "vitest";

import type { ObserveOutcome } from "../../app/observe-notes.js";
import { ObservationsScheduler, type ScheduleObservationsTick } from "./observations-scheduler.js";

const OK: ObserveOutcome = { outcome: "completed", notesProcessed: 0, written: 0, skippedUnchanged: 0, deleted: 0, rejected: 0, llmErrors: 0 };

function harness(over: { ids?: () => Promise<string[]>; execute?: (t: string) => Promise<ObserveOutcome> } = {}) {
  let fire: (() => void) | undefined;
  const cancel = vi.fn();
  const scheduleTick = vi.fn<ScheduleObservationsTick>((cb) => ((fire = cb), { cancel }));
  const calls: string[] = [];
  const events: string[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const onTenantError = vi.fn();
  const onListError = vi.fn();
  const s = new ObservationsScheduler({
    intervalMs: 1000,
    listActiveTenantIds: over.ids ?? (async () => ["a", "b", "c"]),
    observe: { execute: async ({ tenantId }) => (calls.push(tenantId), over.execute ? over.execute(tenantId) : OK) },
    now: () => new Date(1_700_000_000_500),
    clock: (() => { let ms = 0; return () => (ms += 250); })(),
    metrics: {
      observationsTick: (o) => void events.push(`tick:${o}`),
      observationsTickError: (w) => void events.push(`err:${w}`),
      observationsLastTick: (t) => void events.push(`last:${t}`),
      observationsTickShape: (sec, n) => void events.push(`shape:${sec}:${n}`),
    },
    logger: { info: (event, fields) => void logs.push({ event, fields }), warn: () => undefined },
    scheduleTick,
    onTenantError,
    onListError,
  });
  return { s, calls, events, logs, cancel, scheduleTick, onTenantError, onListError, fire: () => fire?.() };
}

describe("ObservationsScheduler", () => {
  it("runs tenants sequentially and logs one summary", async () => {
    let active = 0;
    let maxActive = 0;
    const h = harness({
      execute: async (t) => {
        maxActive = Math.max(maxActive, ++active);
        await Promise.resolve();
        active--;
        return t === "a" ? { ...OK, written: 2, deleted: 1 } : { ...OK, outcome: "budget_stopped" };
      },
    });
    await h.s.tick();
    expect(h.calls).toEqual(["a", "b", "c"]);
    expect(maxActive).toBe(1);
    expect(h.events).toEqual(["tick:ok", "last:1700000000", "shape:0.25:3"]);
    expect(h.logs).toEqual([{ event: "agent_notes.observations_tick", fields: { tenants: 3, written_total: 2, deleted_total: 1, budget_stopped_tenants: 2, duration_ms: 250 } }]);
  });

  it("a tenant error is reported and does not stop the others", async () => {
    const h = harness({ execute: async (t) => { if (t === "b") throw new Error("boom"); return OK; } });
    await h.s.tick();
    expect(h.calls).toEqual(["a", "b", "c"]);
    expect(h.onTenantError).toHaveBeenCalledWith("b", expect.any(Error));
    expect(h.events).toEqual(["err:tenant", "tick:ok", "last:1700000000", "shape:0.25:3"]);
  });

  it("a failing listing is counted, skips the tick, and the next tick retries", async () => {
    let fail = true;
    const h = harness({ ids: async () => { if (fail) throw new Error("db"); return ["a"]; } });
    await h.s.tick();
    expect(h.onListError).toHaveBeenCalledOnce();
    expect(h.events).toEqual(["err:list", "tick:list_failed", "last:1700000000"]);
    expect(h.calls).toEqual([]);
    fail = false;
    await h.s.tick();
    expect(h.calls).toEqual(["a"]);
  });

  it("an overlapping tick is skipped without a heartbeat", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({ ids: async () => ["a"], execute: async () => (await gate, OK) });
    const first = h.s.tick();
    await h.s.tick();
    expect(h.events).toEqual(["tick:skipped_overlap"]);
    release();
    await first;
    expect(h.calls).toEqual(["a"]);
  });

  it("creates no timer until started; start and stop are idempotent", async () => {
    const h = harness({ ids: async () => ["a"] });
    expect(h.scheduleTick).not.toHaveBeenCalled();
    h.s.start();
    h.s.start();
    expect(h.scheduleTick).toHaveBeenCalledOnce();
    h.fire();
    await vi.waitFor(() => expect(h.calls).toEqual(["a"]));
    h.s.stop();
    h.s.stop();
    expect(h.cancel).toHaveBeenCalledOnce();
  });
});
