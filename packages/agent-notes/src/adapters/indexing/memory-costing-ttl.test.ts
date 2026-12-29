import { describe, expect, it } from "vitest";

import { MemoryCostingTtl } from "./memory-costing-ttl.js";

const bridge = (days: number | null) => new MemoryCostingTtl({ resolve: async (t) => ({ defaultTtlDays: t === "a" ? days : null }) as never });

describe("MemoryCostingTtl", () => {
  it("maps a stored ttl through and null to undefined, per tenant", async () => {
    expect(await bridge(14).defaultTtlDays("a")).toBe(14);
    expect(await bridge(14).defaultTtlDays("b")).toBeUndefined();
    expect(await bridge(null).defaultTtlDays("a")).toBeUndefined();
  });
  it("captureAllowed maps the setting per tenant and fails closed when the resolver throws", async () => {
    const r = new MemoryCostingTtl({ resolve: async (t) => ({ captureAllowed: t === "a" }) as never });
    expect(await r.captureAllowed("a")).toBe(true);
    expect(await r.captureAllowed("b")).toBe(false);
    expect(await new MemoryCostingTtl({ resolve: async () => { throw new Error("db"); } }).captureAllowed("a")).toBe(false);
  });
  it("propagates a resolver error (RememberNote guards it)", async () => {
    const b = new MemoryCostingTtl({ resolve: async () => { throw new Error("db"); } });
    await expect(b.defaultTtlDays("a")).rejects.toThrow("db");
  });
});
