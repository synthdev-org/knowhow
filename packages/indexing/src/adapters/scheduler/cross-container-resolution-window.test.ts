// Unit tests for CrossContainerResolutionWindow (docs/plans/plan-workstream-d.md Phase 4's own
// testing brief: trailing-window maintenance, a tenant's first-ever tick, and the
// process-restart-resets-to-empty case). A small, fixture-sized `windowSize` is injected directly
// (constructor param, not a config knob — see this class's own header comment) so the trimming
// behavior is provable without waiting for 24 real ticks.

import { describe, expect, it, vi } from "vitest";

import { CrossContainerResolutionWindow } from "./cross-container-resolution-window.js";

describe("CrossContainerResolutionWindow.recordTick", () => {
  it("a tenant's first-ever tick calls the rate function with a window containing exactly that one run (empty window before it)", () => {
    const rateFn = vi.fn(() => 0.5);
    const window = new CrossContainerResolutionWindow({ windowSize: 3, rateFn });

    const rate = window.recordTick("tenant-1", { crossContainerEdgesResolved: 2, crossContainerEdgesDropped: 1 });

    expect(rateFn).toHaveBeenCalledWith([{ crossContainerEdgesResolved: 2, crossContainerEdgesDropped: 1 }]);
    expect(rate).toBe(0.5);
  });

  it("retains only the most recent windowSize entries once more ticks than the window have run, not a growing window", () => {
    const rateFn = vi.fn(() => 0);
    const window = new CrossContainerResolutionWindow({ windowSize: 3, rateFn });

    for (let i = 1; i <= 5; i++) {
      window.recordTick("tenant-1", { crossContainerEdgesResolved: i, crossContainerEdgesDropped: 0 });
    }

    expect(rateFn).toHaveBeenCalledTimes(5);
    // The 5th call's window holds only ticks 3, 4, 5 (oldest two dropped) — length 3, never 5.
    expect(rateFn).toHaveBeenLastCalledWith([
      { crossContainerEdgesResolved: 3, crossContainerEdgesDropped: 0 },
      { crossContainerEdgesResolved: 4, crossContainerEdgesDropped: 0 },
      { crossContainerEdgesResolved: 5, crossContainerEdgesDropped: 0 },
    ]);
  });

  it("maintains an independent window per tenant", () => {
    const rateFn = vi.fn(() => 0);
    const window = new CrossContainerResolutionWindow({ windowSize: 2, rateFn });

    window.recordTick("tenant-1", { crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 });
    window.recordTick("tenant-2", { crossContainerEdgesResolved: 9, crossContainerEdgesDropped: 0 });
    window.recordTick("tenant-1", { crossContainerEdgesResolved: 2, crossContainerEdgesDropped: 0 });

    // tenant-1's third call (this test's third recordTick overall) sees only tenant-1's own two
    // entries — tenant-2's entry never leaks into tenant-1's window.
    expect(rateFn).toHaveBeenNthCalledWith(3, [
      { crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 },
      { crossContainerEdgesResolved: 2, crossContainerEdgesDropped: 0 },
    ]);
  });

  it("a process restart resets a tenant's window to empty — a fresh instance carries no memory of a prior instance's ticks", () => {
    const windowBeforeRestart = new CrossContainerResolutionWindow({ windowSize: 3, rateFn: vi.fn(() => 0) });
    windowBeforeRestart.recordTick("tenant-1", { crossContainerEdgesResolved: 5, crossContainerEdgesDropped: 5 });
    windowBeforeRestart.recordTick("tenant-1", { crossContainerEdgesResolved: 5, crossContainerEdgesDropped: 5 });

    // Simulates a process restart: `resolution-scheduler.ts` holds exactly one
    // CrossContainerResolutionWindow instance for the process's lifetime, constructed once in
    // ResolutionScheduler's own constructor — a restart means a brand-new instance, not a reset()
    // call, since nothing about this in-memory Map survives a process boundary.
    const rateFnAfterRestart = vi.fn(() => 0);
    const windowAfterRestart = new CrossContainerResolutionWindow({ windowSize: 3, rateFn: rateFnAfterRestart });
    windowAfterRestart.recordTick("tenant-1", { crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 });

    // Exactly the one new entry — not the two pre-restart entries plus this one.
    expect(rateFnAfterRestart).toHaveBeenCalledWith([{ crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 }]);
  });

  it("defaults to the real crossContainerResolutionRate domain function when no rateFn is injected", () => {
    const window = new CrossContainerResolutionWindow({ windowSize: 24 });

    const rate = window.recordTick("tenant-1", { crossContainerEdgesResolved: 3, crossContainerEdgesDropped: 1 });

    expect(rate).toBe(0.75);
  });
});
