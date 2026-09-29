// Unit tests for `ResolutionScheduler` (docs/plans/plan-code-ast-analysis.md
// Phase 4's own testing brief — per-container failure isolation and the 2h
// timeout abort, distinguishable from a normal completion). Mirrors
// `raptor-scheduler.test.ts`'s classification/structure (rule-testing rule 7
// — nothing real is involved when a fake `scheduleTick`/`containerDiscovery`/
// `resolveCrossFileEdges` is injected, so this is a unit suite) and rule 6
// (no sleep-based waits — every scenario drives ticks/timeouts
// deterministically via `vi.useFakeTimers()`).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CrossContainerCandidate } from "@knowhow/code-analysis";

import {
  nodeResolutionIntervalTick,
  ResolutionScheduler,
  type ContainerDiscovery,
  type CrossFileEdgeResolver,
  type ScheduledResolutionTick,
  type ScheduleResolutionTick,
  type TenantCandidateIndexBuilderPort,
} from "./resolution-scheduler.js";

/** Trivial default — an empty tenant-wide index every time, so every existing test (none of
 * which is about Decision 16's cross-container candidate step) is unaffected. Tests that DO
 * exercise the new step build their own via `fakeTenantCandidateIndexBuilder` with real behavior. */
const DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS = 60_000;

function fakeTenantCandidateIndexBuilder(
  behavior: (tenantID: string) => Promise<CrossContainerCandidate[]> = async () => [],
): TenantCandidateIndexBuilderPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    build: vi.fn(async (tenantID: string) => {
      calls.push(tenantID);
      return behavior(tenantID);
    }),
  };
}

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
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
        tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
        tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
        tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
        tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
        tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
        tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
        containerDiscovery,
      });

      await scheduler.tick();

      expect(infoSpy).toHaveBeenCalledWith(
        "indexing: resolution run completed for a container",
        expect.objectContaining({ tenantId: "tenant-1", repo: "acme/a", branch: "main", result: { durationMs: 42 } }),
      );
    });

    // CODE-REVIEW FIX (2026-09-28): pins the exact regression the removed `CONTAINER_TIMED_OUT`
    // `Symbol` sentinel existed to prevent — `execute()`'s port type is `Promise<unknown>`, so a
    // conforming resolver is free to legitimately resolve `undefined`. That must still count as a
    // successful run (onContainerSuccess fires, no onContainerTimeout/onContainerError), not be
    // silently conflated with "timed out or errored" the way a naive `result === undefined` check
    // on the raced value would.
    it("fires on a successful run that legitimately resolves undefined, not just on a timeout/error", async () => {
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [{ repo: "acme/a", branch: "main" }],
      });
      const resolver = fakeResolver(async () => undefined);
      const successes: Array<{ tenantID: string; repo: string; branch: string; result: unknown }> = [];
      const timeouts: string[] = [];
      const errors: string[] = [];

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 60_000,
        resolveCrossFileEdges: resolver,
        tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
        tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
        containerDiscovery,
        onContainerSuccess: (tenantID, repo, branch, result) => successes.push({ tenantID, repo, branch, result }),
        onContainerTimeout: (_tenantID, repo) => timeouts.push(repo),
        onContainerError: (_tenantID, repo) => errors.push(repo),
      });

      await scheduler.tick();

      expect(successes).toEqual([{ tenantID: "tenant-1", repo: "acme/a", branch: "main", result: undefined }]);
      expect(timeouts).toEqual([]);
      expect(errors).toEqual([]);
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
          tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
          tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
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

// Decision 16 (docs/plans/plan-workstream-d.md Phase 1/2) — the new per-tenant tenant-wide
// candidate-index build step, run once per tenant per tick before that tenant's per-container
// loop, and threaded into every container's `execute()` call for that tenant this tick.
describe("ResolutionScheduler.tick — tenant-wide candidate-index build (Decision 16)", () => {
  it("builds the index once per tenant per tick and threads the same result into every container's execute() call", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [
        { repo: "acme/a", branch: "main" },
        { repo: "acme/b", branch: "main" },
      ],
    });
    const candidate = { containerId: "acme/c#main", repo: "acme/c", branch: "main", packageName: "shared", manifestBasename: "package.json" };
    const tenantCandidateIndexBuilder = fakeTenantCandidateIndexBuilder(async () => [candidate]);
    const executeCalls: Array<{ repo: string; crossContainerCandidates: CrossContainerCandidate[] }> = [];
    const resolver: CrossFileEdgeResolver = {
      execute: vi.fn(async (_tenantID: string, repo: string, _branch: string, crossContainerCandidates: CrossContainerCandidate[]) => {
        executeCalls.push({ repo, crossContainerCandidates });
        return undefined;
      }),
    };

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      tenantCandidateIndexBuilder,
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
      containerDiscovery,
    });

    await scheduler.tick();

    expect(tenantCandidateIndexBuilder.calls).toEqual(["tenant-1"]); // once per tenant, not once per container.
    expect(executeCalls).toEqual([
      { repo: "acme/a", crossContainerCandidates: [candidate] },
      { repo: "acme/b", crossContainerCandidates: [candidate] },
    ]);
  });

  it("a tenant whose index build throws is reported via onTenantIndexBuildError, degrades that tenant to an empty candidate list, and the tick still runs its containers", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [{ repo: "acme/a", branch: "main" }],
    });
    const tenantCandidateIndexBuilder = fakeTenantCandidateIndexBuilder(async () => {
      throw new Error("index build boom");
    });
    const resolver = fakeResolver(async () => undefined);
    const buildErrors: string[] = [];

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      tenantCandidateIndexBuilder,
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
      containerDiscovery,
      onTenantIndexBuildError: (tenantID) => buildErrors.push(tenantID),
    });

    await scheduler.tick();

    expect(buildErrors).toEqual(["tenant-1"]);
    expect(resolver.calls).toEqual([{ tenantID: "tenant-1", repo: "acme/a", branch: "main" }]);
  });

  it("a tenant whose index build exceeds tenantIndexBuildTimeoutMs is aborted with a DISTINCT onTenantIndexBuildTimeout event (not onTenantIndexBuildError), degrades to an empty candidate list, and the tick proceeds to that tenant's containers", async () => {
    vi.useFakeTimers();
    try {
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [{ repo: "acme/a", branch: "main" }],
      });
      const tenantCandidateIndexBuilder = fakeTenantCandidateIndexBuilder(() => new Promise(() => {})); // never resolves
      const resolver = fakeResolver(async () => undefined);
      const buildTimeouts: string[] = [];
      const buildErrors: string[] = [];

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 60_000,
        resolveCrossFileEdges: resolver,
        tenantCandidateIndexBuilder,
        tenantIndexBuildTimeoutMs: 5000,
        containerDiscovery,
        onTenantIndexBuildTimeout: (tenantID) => buildTimeouts.push(tenantID),
        onTenantIndexBuildError: (tenantID) => buildErrors.push(tenantID),
      });

      const tickPromise = scheduler.tick();
      await vi.advanceTimersByTimeAsync(5000);
      await tickPromise;

      expect(buildTimeouts).toEqual(["tenant-1"]);
      expect(buildErrors).toEqual([]); // a timeout is NOT also reported as a build error.
      expect(resolver.calls).toEqual([{ tenantID: "tenant-1", repo: "acme/a", branch: "main" }]); // the tick moved on.
    } finally {
      vi.useRealTimers();
    }
  });

  it("builds an independent index per tenant", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [{ repo: "acme/a", branch: "main" }],
      "tenant-2": [{ repo: "acme/b", branch: "main" }],
    });
    const tenantCandidateIndexBuilder = fakeTenantCandidateIndexBuilder(async (tenantID) => [
      { containerId: `${tenantID}#c`, repo: tenantID, branch: "main", packageName: tenantID, manifestBasename: "package.json" },
    ]);
    const executeCalls: Array<{ tenantID: string; crossContainerCandidates: CrossContainerCandidate[] }> = [];
    const resolver: CrossFileEdgeResolver = {
      execute: vi.fn(async (tenantID: string, _repo: string, _branch: string, crossContainerCandidates: CrossContainerCandidate[]) => {
        executeCalls.push({ tenantID, crossContainerCandidates });
        return undefined;
      }),
    };

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1", "tenant-2"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      tenantCandidateIndexBuilder,
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
      containerDiscovery,
    });

    await scheduler.tick();

    expect(tenantCandidateIndexBuilder.calls).toEqual(["tenant-1", "tenant-2"]);
    expect(executeCalls).toEqual([
      {
        tenantID: "tenant-1",
        crossContainerCandidates: [
          { containerId: "tenant-1#c", repo: "tenant-1", branch: "main", packageName: "tenant-1", manifestBasename: "package.json" },
        ],
      },
      {
        tenantID: "tenant-2",
        crossContainerCandidates: [
          { containerId: "tenant-2#c", repo: "tenant-2", branch: "main", packageName: "tenant-2", manifestBasename: "package.json" },
        ],
      },
    ]);
  });
});

// docs/plans/plan-workstream-d.md Phase 4 — the per-tenant cross-container resolution-rate
// event, aggregated across every container a tenant has this tick and logged exactly once per
// tenant per tick (not once per container).
describe("ResolutionScheduler.tick — cross-container resolution rate (Phase 4)", () => {
  it("aggregates crossContainerEdgesResolved/Dropped across every container a tenant has this tick, and fires onCrossContainerResolutionRate exactly once for that tenant", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [
        { repo: "acme/a", branch: "main" },
        { repo: "acme/b", branch: "main" },
      ],
    });
    const resolver = fakeResolver(async (_tenantID, repo) =>
      repo === "acme/a"
        ? { crossContainerEdgesResolved: 3, crossContainerEdgesDropped: 1 }
        : { crossContainerEdgesResolved: 2, crossContainerEdgesDropped: 0 },
    );
    const rateEvents: Array<{ tenantID: string; rate: number; windowSize: number }> = [];

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
      containerDiscovery,
      onCrossContainerResolutionRate: (tenantID, rate, windowSize) => rateEvents.push({ tenantID, rate, windowSize }),
    });

    await scheduler.tick();

    // Summed across both containers: resolved = 3 + 2 = 5, dropped = 1 + 0 = 1, rate = 5/6.
    expect(rateEvents).toEqual([{ tenantID: "tenant-1", rate: 5 / 6, windowSize: 24 }]);
  });

  it("a container that errors or times out contributes zero to the tenant's aggregated counts, rather than throwing", async () => {
    vi.useFakeTimers();
    try {
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [
          { repo: "acme/slow", branch: "main" },
          { repo: "acme/broken", branch: "main" },
          { repo: "acme/fine", branch: "main" },
        ],
      });
      const resolver = fakeResolver(async (_tenantID, repo) => {
        if (repo === "acme/slow") return new Promise(() => {});
        if (repo === "acme/broken") throw new Error("boom");
        return { crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 };
      });
      const rateEvents: Array<{ tenantID: string; rate: number; windowSize: number }> = [];

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 5000,
        resolveCrossFileEdges: resolver,
        tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
        tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
        containerDiscovery,
        onContainerError: () => {},
        onContainerTimeout: () => {},
        onCrossContainerResolutionRate: (tenantID, rate, windowSize) => rateEvents.push({ tenantID, rate, windowSize }),
      });

      const tickPromise = scheduler.tick();
      await vi.advanceTimersByTimeAsync(5000);
      await tickPromise;

      // Only "acme/fine" contributed: resolved=1, dropped=0 -> rate 1.
      expect(rateEvents).toEqual([{ tenantID: "tenant-1", rate: 1, windowSize: 24 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a result missing the cross-container count fields (e.g. undefined, or a pre-Phase-4 shape) is treated as {0, 0}, not NaN", async () => {
    const containerDiscovery = fakeContainerDiscovery({
      "tenant-1": [{ repo: "acme/a", branch: "main" }],
    });
    const resolver = fakeResolver(async () => undefined);
    const rateEvents: Array<{ tenantID: string; rate: number; windowSize: number }> = [];

    const scheduler = new ResolutionScheduler({
      intervalMs: 1000,
      tenantIds: ["tenant-1"],
      containerTimeoutMs: 60_000,
      resolveCrossFileEdges: resolver,
      tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
      tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
      containerDiscovery,
      onCrossContainerResolutionRate: (tenantID, rate, windowSize) => rateEvents.push({ tenantID, rate, windowSize }),
    });

    await scheduler.tick();

    expect(rateEvents).toEqual([{ tenantID: "tenant-1", rate: 0, windowSize: 24 }]);
  });

  it("defaults to a console.info logging the event when no onCrossContainerResolutionRate hook is provided", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const containerDiscovery = fakeContainerDiscovery({
        "tenant-1": [{ repo: "acme/a", branch: "main" }],
      });
      const resolver = fakeResolver(async () => ({ crossContainerEdgesResolved: 1, crossContainerEdgesDropped: 0 }));

      const scheduler = new ResolutionScheduler({
        intervalMs: 1000,
        tenantIds: ["tenant-1"],
        containerTimeoutMs: 60_000,
        resolveCrossFileEdges: resolver,
        tenantCandidateIndexBuilder: fakeTenantCandidateIndexBuilder(),
        tenantIndexBuildTimeoutMs: DEFAULT_TENANT_INDEX_BUILD_TIMEOUT_MS,
        containerDiscovery,
      });

      await scheduler.tick();

      expect(infoSpy).toHaveBeenCalledWith("cross-container-resolution-rate", { tenantId: "tenant-1", rate: 1, windowSize: 24 });
    } finally {
      infoSpy.mockRestore();
    }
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
