// Unit tests for `ResolutionScheduler` (docs/plans/plan-code-ast-analysis.md
// Phase 4's own testing brief — per-container failure isolation and the 2h
// timeout abort, distinguishable from a normal completion). Mirrors
// `raptor-scheduler.test.ts`'s classification/structure (rule-testing rule 7
// — nothing real is involved when a fake `scheduleTick`/`containerDiscovery`/
// `resolveCrossFileEdges` is injected, so this is a unit suite) and rule 6
// (no sleep-based waits — every scenario drives ticks/timeouts
// deterministically via `vi.useFakeTimers()`).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  nodeResolutionIntervalTick,
  ResolutionScheduler,
  type ContainerDiscovery,
  type CrossFileEdgeResolver,
  type ScheduledResolutionTick,
  type ScheduleResolutionTick,
} from "./resolution-scheduler.js";

function fakeContainerDiscovery(byTenant: Record<string, Array<{ repo: string; branch: string }>>): ContainerDiscovery & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    listCodeContainers: vi.fn(async (tenantID: string) => {
      calls.push(tenantID);
      if (!(tenantID in byTenant)) {
        throw new Error(`no fixture containers for tenant "${tenantID}"`);
      }
      return byTenant[tenantID]!;
    }),
  };
}

function fakeResolver(
  behavior: (tenantID: string, repo: string, branch: string) => Promise<unknown>,
): CrossFileEdgeResolver & { calls: Array<{ tenantID: string; repo: string; branch: string }> } {
  const calls: Array<{ tenantID: string; repo: string; branch: string }> = [];
  return {
    calls,
    execute: vi.fn(async (tenantID: string, repo: string, branch: string) => {
      calls.push({ tenantID, repo, branch });
      return behavior(tenantID, repo, branch);
    }),
  };
}

describe("ResolutionScheduler.tick", () => {
  it("runs container discovery then one resolution per discovered container, for every configured tenant", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [
        { repo: "acme/a", branch: "main" },
        { repo: "acme/b", branch: "main" },
      ],
      "tenant-2": [{ repo: "acme/c", branch: "main" }],
    });
    const resolver = fakeResolver(async () => undefined);

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1", "tenant-2"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      containerDiscovery,
    });

    await scheduler.tick();

    expect(containerDiscovery.calls).toEqual(["tenant-1", "tenant-2"]);
    expect(resolver.calls).toEqual([
      { tenantID: "tenant-1", repo: "acme/a", branch: "main" },
      { tenantID: "tenant-1", repo: "acme/b", branch: "main" },
      { tenantID: "tenant-2", repo: "acme/c", branch: "main" },
    ]);
  });

  it("a tenant whose container discovery throws is skipped, and the tick still runs the remaining tenants", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-2": [{ repo: "acme/c", branch: "main" }],
    });
    const resolver = fakeResolver(async () => undefined);
    const discoveryErrors: string[] = [];

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1", "tenant-2"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      containerDiscovery,
      onTenantDiscoveryError: (tenantID) => discoveryErrors.push(tenantID),
    });

    await scheduler.tick();

    expect(discoveryErrors).toEqual(["tenant-1"]);
    expect(resolver.calls).toEqual([{ tenantID: "tenant-2", repo: "acme/c", branch: "main" }]);
  });

  it("one container's run throwing is caught and logged, and the tick proceeds to the next container", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [
        { repo: "acme/broken", branch: "main" },
        { repo: "acme/fine", branch: "main" },
      ],
    });
    const resolver = fakeResolver(async (_tenantID, repo) => {
      if (repo === "acme/broken") {
        throw new Error("boom");
      }
      return undefined;
    });
    const containerErrors: Array<{ repo: string }> = [];

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      containerDiscovery,
      onContainerError: (_tenantID, repo) => containerErrors.push({ repo }),
    });

    await scheduler.tick();

    expect(containerErrors).toEqual([{ repo: "acme/broken" }]);
    expect(resolver.calls.map((c) => c.repo)).toEqual(["acme/broken", "acme/fine"]);
  });

  it("a container exceeding containerTimeoutMs is aborted with a DISTINCT onContainerTimeout event (not onContainerError), and the tick proceeds to the next container", async () => {
    vi.useFakeTimers();
    try {
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [
          { repo: "acme/slow", branch: "main" },
          { repo: "acme/fast", branch: "main" },
        ],
      });
      const resolver = fakeResolver(async (_tenantID, repo) => {
        if (repo === "acme/slow") {
          return new Promise(() => {}); // never resolves — exceeds the cap.
        }
        return undefined;
      });
      const timeouts: Array<{ repo: string }> = [];
      const containerErrors: Array<{ repo: string }> = [];

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 5000,
        resolveCrossFileEdges: resolver,
        containerDiscovery,
        onContainerTimeout: (_tenantID, repo) => timeouts.push({ repo }),
        onContainerError: (_tenantID, repo) => containerErrors.push({ repo }),
      });

      const tickPromise = scheduler.tick();
      await vi.advanceTimersByTimeAsync(5000);
      await tickPromise;

      expect(timeouts).toEqual([{ repo: "acme/slow" }]);
      expect(containerErrors).toEqual([]); // a timeout is NOT also reported as a container error.
      expect(resolver.calls.map((c) => c.repo)).toEqual(["acme/slow", "acme/fast"]); // the tick moved on.
    } finally {
      vi.useRealTimers();
    }
  });

  it("with zero configured tenants, a tick completes as a no-op", async () => {
    const containerDiscovery = fakeContainerDiscovery({});
    const resolver = fakeResolver(async () => undefined);

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: [],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      containerDiscovery,
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(resolver.calls).toEqual([]);
  });

  // docs/plans/plan-extend-graph.md Phase 3 — onContainerSuccess is a NEW
  // hook; existing callers that never pass it must be unaffected beyond the
  // new default console.info path firing (this suite's other tests above
  // never pass onContainerSuccess either, so they already double as a
  // regression check that adding this hook didn't change any existing
  // assertion's outcome).
  describe("onContainerSuccess", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("fires with the container's result on a successful run when a custom hook is provided", async () => {
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [{ repo: "acme/a", branch: "main" }],
      });
      const resolver = fakeResolver(async () => ({ durationMs: 42 }));
      const successes: Array<{ tenantID: string; repo: string; branch: string; result: unknown }> = [];

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 60_000,
        resolveCrossFileEdges: resolver,
        containerDiscovery,
        onContainerSuccess: (tenantID, repo, branch, result) => successes.push({ tenantID, repo, branch, result }),
      });

      await scheduler.tick();

      expect(successes).toEqual([{ tenantID: "tenant-1", repo: "acme/a", branch: "main", result: { durationMs: 42 } }]);
    });

    it("defaults to a console.info logging the full result when no hook is provided (existing callers unaffected)", async () => {
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [{ repo: "acme/a", branch: "main" }],
      });
      const resolver = fakeResolver(async () => ({ durationMs: 42 }));

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 60_000,
        resolveCrossFileEdges: resolver,
        containerDiscovery,
      });

      await scheduler.tick();

      expect(infoSpy).toHaveBeenCalledWith(
        "indexing: resolution run completed for a container",
        expect.objectContaining({ tenantId: "tenant-1", repo: "acme/a", branch: "main", result: { durationMs: 42 } }),
      );
    });

    it("does not fire on a timeout or a container error", async () => {
      vi.useFakeTimers();
      try {
        const containerDiscovery = fakeContainerDiscovery({
          "tenant-1": [
            { repo: "acme/slow", branch: "main" },
            { repo: "acme/broken", branch: "main" },
          ],
        });
        const resolver = fakeResolver(async (_tenantID, repo) => {
          if (repo === "acme/slow") return new Promise(() => {});
          throw new Error("boom");
        });
        const successes: string[] = [];

        const scheduler = new ResolutionScheduler({
          intervalMs: 1000,
          tenantIds: ["tenant-1"],
          containerTimeoutMs: 5000,
          resolveCrossFileEdges: resolver,
          containerDiscovery,
          onContainerSuccess: (_tenantID, repo) => successes.push(repo),
          onContainerTimeout: () => {},
          onContainerError: () => {},
        });

        const tickPromise = scheduler.tick();
        await vi.advanceTimersByTimeAsync(5000);
        await tickPromise;

        expect(successes).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("skips a tick already in flight rather than running concurrently", async () => {
    let resolveFirst: (() => void) | undefined;
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [{ repo: "acme/a", branch: "main" }],
    });
    const resolver = fakeResolver(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      containerDiscovery,
    });

    const firstTick = scheduler.tick();
    const secondTick = scheduler.tick(); // fires while the first is still in flight — skipped.

    // Flush microtasks until the first tick's own resolver call has actually
    // dispatched and captured `resolveFirst` — no real/fake timers involved
    // (rule-testing rule 6): the resolver's OWN promise, not
    // `containerTimeoutMs`, is what gates this test's completion.
    await vi.waitFor(() => {
      if (!resolveFirst) throw new Error("resolver not yet dispatched");
    });
    resolveFirst?.();

    await Promise.all([firstTick, secondTick]);

    expect(resolver.calls).toHaveLength(1);
  });
});

describe("nodeResolutionIntervalTick — the real setInterval/clearInterval adapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires the callback on each elapsed interval via the real setInterval", () => {
    let calls = 0;
    nodeResolutionIntervalTick(() => {
      calls += 1;
    }, 1000);

    expect(calls).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(calls).toBe(2);
  });

  it("cancel() stops further firing via the real clearInterval", () => {
    let calls = 0;
    const handle: ScheduledResolutionTick = nodeResolutionIntervalTick(() => {
      calls += 1;
    }, 1000);

    vi.advanceTimersByTime(1000);
    expect(calls).toBe(1);

    handle.cancel();
    vi.advanceTimersByTime(5000);
    expect(calls).toBe(1);
  });

  it("type-checks as a real ScheduleResolutionTick", () => {
    const scheduleTick: ScheduleResolutionTick = nodeResolutionIntervalTick;
    const handle = scheduleTick(() => {}, 1000);
    handle.cancel();
  });
});
