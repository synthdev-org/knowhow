import { describe, expect, it } from "vitest";

import { GenerationScheduler, type GenerationSchedulerOptions } from "./generation-scheduler.js";

const tenants = (...ids: string[]) => ({ listCreatedBefore: async () => ids.map((id) => ({ id }) as never) });
const make = (over: Partial<GenerationSchedulerOptions> = {}) => new GenerationScheduler({ intervalMs: 1000, tenants: tenants("a", "b", "c"), tenantIds: ["a", "b", "c"], runTenant: async () => {}, ...over });

describe("GenerationScheduler", () => {
  it("visits only allowlisted tenants, one after another", async () => {
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    await make({
      tenantIds: ["c", "a"],
      runTenant: async (id) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        order.push(id);
        active--;
      },
    }).tick();
    expect(order).toEqual(["a", "c"]);
    expect(peak).toBe(1);
  });

  it("tenant A failing never stops tenant B", async () => {
    const seen: string[] = [];
    const errors: string[] = [];
    await make({
      runTenant: async (id) => {
        seen.push(id);
        if (id === "a") throw new Error("boom");
      },
      onTenantError: (id) => void errors.push(id),
    }).tick();
    expect(seen).toEqual(["a", "b", "c"]);
    expect(errors).toEqual(["a"]);
  });

  it("counts a failed tick (tenant enumeration) and never throws; the next tick still runs", async () => {
    let failing = true;
    let failures = 0;
    let ran = 0;
    const s = make({
      tenants: { listCreatedBefore: async () => (failing ? Promise.reject(new Error("db")) : [{ id: "a" } as never]) },
      runTenant: async () => void ran++,
      onTickFailed: () => void failures++,
    });
    await s.tick();
    failing = false;
    await s.tick();
    expect([failures, ran]).toEqual([1, 1]);
  });

  it("an empty allowlist does nothing, not even a tenant listing", async () => {
    let listed = 0;
    await make({ tenantIds: [], tenants: { listCreatedBefore: async () => (listed++, []) } }).tick();
    expect(listed).toBe(0);
  });

  it("never overlaps two ticks (a global bound of one run)", async () => {
    let release: () => void = () => {};
    let ran = 0;
    const s = make({ tenantIds: ["a"], runTenant: () => new Promise<void>((r) => { ran++; release = r; }) });
    const first = s.tick();
    await new Promise((r) => setTimeout(r, 0));
    await s.tick();
    expect(ran).toBe(1);
    release();
    await first;
  });

  it("starts once on the injected timer and stop cancels it", () => {
    let scheduled = 0;
    let cancelled = 0;
    const s = make({ scheduleTick: () => (scheduled++, { cancel: () => void cancelled++ }) });
    s.start();
    s.start();
    s.stop();
    expect([scheduled, cancelled]).toEqual([1, 1]);
  });
});
