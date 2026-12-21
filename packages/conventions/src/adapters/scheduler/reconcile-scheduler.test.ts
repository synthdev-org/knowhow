import { describe, expect, it } from "vitest";

import { ReconcileScheduler } from "./reconcile-scheduler.js";

describe("ReconcileScheduler", () => {
  it("starts once, ticks on the injected timer, and stop cancels it", async () => {
    let fire: () => void = () => {};
    let cancelled = 0;
    let scheduled = 0;
    let ran = 0;
    const s = new ReconcileScheduler({
      intervalMs: 1000,
      run: async () => void ran++,
      scheduleTick: (cb) => {
        scheduled++;
        fire = cb;
        return { cancel: () => void cancelled++ };
      },
    });
    s.start();
    s.start();
    expect(scheduled).toBe(1);
    fire();
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toBe(1);
    await s.tick();
    expect(ran).toBe(2);
    s.stop();
    expect(cancelled).toBe(1);
  });

  it("never overlaps two ticks", async () => {
    let release: () => void = () => {};
    let ran = 0;
    const s = new ReconcileScheduler({ intervalMs: 1, run: () => new Promise<void>((r) => { ran++; release = r; }) });
    const first = s.tick();
    await s.tick();
    expect(ran).toBe(1);
    release();
    await first;
    const second = s.tick();
    expect(ran).toBe(2);
    release();
    await second;
  });

  it("a failing run reports through onTickFailed, never throws, and the next tick still runs", async () => {
    const failures: unknown[] = [];
    const succeeded: Date[] = [];
    let n = 0;
    const s = new ReconcileScheduler({
      intervalMs: 1,
      run: async () => {
        if (n++ === 0) throw new Error("boom");
      },
      onTickFailed: (e) => failures.push(e),
      onTickSucceeded: (at) => succeeded.push(at),
      now: () => new Date(5),
    });
    await expect(s.tick()).resolves.toBeUndefined();
    await s.tick();
    expect(failures).toHaveLength(1);
    expect(succeeded).toEqual([new Date(5)]);
  });
});
