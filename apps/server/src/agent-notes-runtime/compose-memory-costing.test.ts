import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

import { composeMemoryCosting, instrumentStore, type MemoryCostingDeps } from "./compose-memory-costing.js";

const deps = () => {
  const createCounter = vi.fn(() => ({ add: vi.fn() }));
  const d = {
    config: { expiryEnabled: true },
    pools: {} as MemoryCostingDeps["pools"],
    tenantResolver: {} as MemoryCostingDeps["tenantResolver"],
    usageQuery: { summarize: vi.fn(async () => []) },
    usageSummary: { execute: vi.fn(async () => []) },
    meter: { createCounter, createHistogram: vi.fn(() => ({ record: vi.fn() })) } as unknown as Meter,
  } satisfies MemoryCostingDeps;
  return { d, createCounter };
};

describe("composeMemoryCosting", () => {
  it("builds the store, the TTL seam, the budget guard and the three wrappers", () => {
    const { d, createCounter } = deps();
    const c = composeMemoryCosting(d)!;
    expect(Object.keys(c.http).sort()).toEqual(["getMemoryCosting", "getMemoryCostingSpend", "logger", "metrics", "updateMemoryCosting"]);
    expect(c.budgetGuard).toBeDefined();
    expect(c.tenantNoteSettings).toBeDefined();
    expect(createCounter).toHaveBeenCalledTimes(9);
  });

  it("a failing settings read is logged and counted, not swallowed (resolve still fails open to the defaults)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { d } = deps();
    const boom = { resolve: async () => { throw new Error("db down"); } } as unknown as MemoryCostingDeps["tenantResolver"];
    const c = composeMemoryCosting({ ...d, tenantResolver: boom })!;
    expect(await c.store.resolve("t")).toMatchObject({ observationsEnabled: false });
    expect(warn).toHaveBeenCalledWith("memory_costing.resolve_failed", { errorClass: "Error" });
    warn.mockRestore();
  });

  it("builds reflect's policy, which denies when the settings read fails (fails closed to reflect off)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { d } = deps();
    const boom = { resolve: async () => { throw new Error("db down"); } } as unknown as MemoryCostingDeps["tenantResolver"];
    const c = composeMemoryCosting({ ...d, tenantResolver: boom })!;
    expect(await c.reflectPolicy.check("t", "m")).toEqual({ allow: false, reason: "reflect_disabled" });
    vi.restoreAllMocks();
  });

  it("logs the effective config at composition", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    composeMemoryCosting(deps().d);
    expect(info.mock.calls.map((c) => c[1])).toEqual([{ expiryEnabled: true }]);
    info.mockRestore();
  });
});

describe("instrumentStore", () => {
  it("times each op, counts failures, and rethrows unchanged", async () => {
    const calls: Array<[string, number, boolean]> = [];
    let t = 0;
    const boom = new Error("db");
    const store = { get: vi.fn(async () => "g"), set: vi.fn(async () => { throw boom; }), resolve: vi.fn(async () => "r") };
    const i = instrumentStore(store as never, { storeCall: (op, s, f) => void calls.push([op, s, f]) }, () => (t += 10));
    expect(await i.get("t")).toBe("g");
    await expect(i.set("t", {} as never)).rejects.toBe(boom);
    expect(await i.resolve("t")).toBe("r");
    expect(calls).toEqual([["get", 0.01, false], ["set", 0.01, true], ["resolve", 0.01, false]]);
  });
});
