import { describe, expect, it, vi } from "vitest";

import type { ReconcileInput, ReconcileOutcome } from "../../app/reconcile-group-notes.js";
import { GroupReconcileScheduler, type ScheduleReconcileTick } from "./group-reconcile-scheduler.js";

const out = (over: Partial<ReconcileOutcome> = {}): ReconcileOutcome => ({ outcome: "ok", scanned: 0, reverted: 0, failed: 0, ...over });

function harness(execute: (i: ReconcileInput) => Promise<ReconcileOutcome>, ids: () => Promise<string[]> = async () => ["a", "b"]) {
  const inputs: ReconcileInput[] = [];
  const ticks: string[] = [];
  const lastTicks: number[] = [];
  const logs: Record<string, unknown>[] = [];
  const onTenantError = vi.fn();
  const s = new GroupReconcileScheduler({
    intervalMs: 1000,
    batch: 7,
    listActiveTenantIds: ids,
    reconcile: { execute: async (i) => (inputs.push(i), execute(i)) },
    metrics: { tick: (o) => void ticks.push(o), lastTick: (s) => void lastTicks.push(s) },
    now: () => new Date(5_000),
    logger: { info: (_e, f) => void logs.push(f), warn: () => undefined },
    scheduleTick: vi.fn<ScheduleReconcileTick>(() => ({ cancel: () => undefined })),
    onTenantError,
  });
  return { s, inputs, ticks, lastTicks, logs, onTenantError };
}

describe("GroupReconcileScheduler", () => {
  it("runs each tenant with the configured batch, sequentially, and counts one ok tick", async () => {
    const h = harness(async () => out());
    await h.s.tick();
    expect(h.inputs).toEqual([{ tenantId: "a", batch: 7 }, { tenantId: "b", batch: 7 }]);
    expect(h.ticks).toEqual(["ok"]);
    expect(h.lastTicks).toEqual([5]);
  });

  it("carries a tenant's cursor to its next tick and forgets it when the pass completes", async () => {
    let n = 0;
    const h = harness(async (i) => (i.tenantId === "a" && n++ === 0 ? out({ outcome: "partial", cursor: "c1" }) : out()), async () => ["a"]);
    await h.s.tick();
    await h.s.tick();
    await h.s.tick();
    expect(h.inputs.map((i) => i.cursor)).toEqual([undefined, "c1", undefined]);
  });

  it("a failing tenant is reported and does not stop the others", async () => {
    const h = harness(async (i) => { if (i.tenantId === "a") throw new Error("boom"); return out({ reverted: 2 }); });
    await h.s.tick();
    expect(h.onTenantError).toHaveBeenCalledWith("a", expect.any(Error));
    expect(h.inputs.map((i) => i.tenantId)).toEqual(["a", "b"]);
    expect(h.logs).toEqual([expect.objectContaining({ reverted_total: 2 })]);
  });

  it("a failing tenant list counts list_failed and runs nothing", async () => {
    const h = harness(async () => out(), async () => { throw new Error("db"); });
    await h.s.tick();
    expect(h.ticks).toEqual(["list_failed"]);
    expect(h.lastTicks).toEqual([5]);
    expect(h.inputs).toEqual([]);
  });
});
