import { describe, expect, it, vi } from "vitest";
import { TenantTickDriver } from "./tenant-tick-driver.js";

function make(over: Partial<ConstructorParameters<typeof TenantTickDriver<number>>[0]> = {}) {
  const calls: string[] = [];
  const driver = new TenantTickDriver<number>({
    intervalMs: 10,
    scheduleTick: (cb) => ({ cancel: () => { calls.push("cancel"); void cb; } }),
    listActiveTenantIds: async () => ["a", "b", "c"],
    runTenant: async (t) => {
      if (t === "b") throw new Error("boom");
      return 1;
    },
    onOverlap: () => { calls.push("overlap"); },
    onListFailed: () => { calls.push("list_failed"); },
    onTenantFailed: (t) => { calls.push(`tenant_failed:${t}`); },
    onDone: (results, tenants) => { calls.push(`done:${results.length}/${tenants}`); },
    ...over,
  });
  return { driver, calls };
}

describe("TenantTickDriver", () => {
  it("keeps going past a failing tenant and reports only successes", async () => {
    const { driver, calls } = make();
    await driver.tick();
    expect(calls).toEqual(["tenant_failed:b", "done:2/3"]);
  });

  it("reports a list failure and runs no tenant", async () => {
    const run = vi.fn();
    const { driver, calls } = make({ listActiveTenantIds: async () => { throw new Error("x"); }, runTenant: run });
    await driver.tick();
    expect(calls).toEqual(["list_failed"]);
    expect(run).not.toHaveBeenCalled();
  });

  it("skips an overlapping tick and recovers afterwards", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { driver, calls } = make({ listActiveTenantIds: async () => { await gate; return []; } });
    const first = driver.tick();
    await driver.tick();
    release();
    await first;
    await driver.tick();
    expect(calls).toEqual(["overlap", "done:0/0", "done:0/0"]);
  });

  it("start and stop are idempotent", () => {
    const { driver, calls } = make();
    driver.start();
    driver.start();
    driver.stop();
    driver.stop();
    expect(calls).toEqual(["cancel"]);
  });
});
