import { describe, expect, it } from "vitest";

import type { StructureTree } from "../domain/dtos.js";
import { DEFAULT_MIN_STABLE_RUNS, EvaluateGoLiveReadiness } from "./evaluate-go-live-readiness.js";
import { createFakeStructureStore, seedObservation, seedTenantConfig } from "./fakes.js";

const TENANT = "tenant-a";

function treeWith(slugs: string[]): StructureTree {
  return { nodes: slugs.map((slug) => ({ slug, title: slug, kind: "cluster", children: [] })) };
}

function seedRun(store: ReturnType<typeof createFakeStructureStore>, rerunRef: string, observedAt: string, slugs: string[]) {
  seedObservation(store.state, TENANT, { rerunRef, observedAt, groupings: [], signature: treeWith(slugs) });
}

describe("EvaluateGoLiveReadiness", () => {
  it("throws TenantConfigNotFoundError when the tenant hasn't been onboarded", async () => {
    const store = createFakeStructureStore();
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store });

    await expect(useCase.execute(TENANT)).rejects.toThrow(/no wiki.tenant_config row/);
  });

  it("stays go-live-pending until enough runs have accumulated (fewer than minStableRuns + 1 observations)", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    seedRun(store, "r2", "2026-07-02T00:00:00Z", ["a", "b"]);
    seedRun(store, "r1", "2026-07-01T00:00:00Z", ["a", "b"]);
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store, config: { minStableRuns: 3 } });

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(false);
    expect(result.tenantConfig.status).toBe("go-live-pending");
  });

  it("flips to active on the Nth consecutive stable run and creates the front_door page", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    seedRun(store, "r4", "2026-07-04T00:00:00Z", ["a", "b"]);
    seedRun(store, "r3", "2026-07-03T00:00:00Z", ["a", "b"]);
    seedRun(store, "r2", "2026-07-02T00:00:00Z", ["a", "b"]);
    seedRun(store, "r1", "2026-07-01T00:00:00Z", ["a", "b"]);
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store, config: { minStableRuns: 3, maxDriftPct: 5 } });

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(true);
    expect(result.tenantConfig.status).toBe("active");
    expect(result.frontDoorPage).toBeDefined();
    expect(result.frontDoorPage!.kind).toBe("front_door");
    expect(store.state.pages.filter((p) => p.kind === "front_door")).toHaveLength(1);
  });

  it("stays go-live-pending when a non-stable run sits inside the trailing window", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    seedRun(store, "r4", "2026-07-04T00:00:00Z", ["a", "b"]);
    seedRun(store, "r3", "2026-07-03T00:00:00Z", ["a", "b", "c", "d"]); // a big jump vs. r2
    seedRun(store, "r2", "2026-07-02T00:00:00Z", ["a", "b"]);
    seedRun(store, "r1", "2026-07-01T00:00:00Z", ["a", "b"]);
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store, config: { minStableRuns: 3, maxDriftPct: 5 } });

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(false);
    expect(result.tenantConfig.status).toBe("go-live-pending");
  });

  it("recovers and activates once enough new stable runs push an old non-stable pair out of the trailing window", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    // r1 -> r2 is a big jump (drift) — on its own this would block activation
    // (mirrors the "non-stable run in the window" case above). r3, r4, r5
    // then accumulate as new stable runs on top of r2's structure.
    seedRun(store, "r1", "2026-07-01T00:00:00Z", ["a", "b"]);
    seedRun(store, "r2", "2026-07-02T00:00:00Z", ["a", "b", "c", "d"]); // big jump vs. r1
    seedRun(store, "r3", "2026-07-03T00:00:00Z", ["a", "b", "c", "d"]);
    seedRun(store, "r4", "2026-07-04T00:00:00Z", ["a", "b", "c", "d"]);
    seedRun(store, "r5", "2026-07-05T00:00:00Z", ["a", "b", "c", "d"]);
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store, config: { minStableRuns: 3, maxDriftPct: 5 } });

    const result = await useCase.execute(TENANT);

    // The trailing window (minStableRuns + 1 = 4 rows) is now [r5, r4, r3,
    // r2] — r1 has been pushed out, so the r1->r2 jump is never paired and
    // never evaluated. Every pairing left inside the window (r5-r4, r4-r3,
    // r3-r2) is 0 drift, so the tenant activates despite the old bad run
    // still being on record.
    expect(result.activated).toBe(true);
    expect(result.tenantConfig.status).toBe("active");
    expect(result.frontDoorPage).toBeDefined();
  });

  it("a manual override flips go-live regardless of the automatic signal", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    // No observation history at all — the automatic path alone could never activate this.
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store });

    const result = await useCase.execute(TENANT, { manualOverride: true });

    expect(result.activated).toBe(true);
    expect(result.tenantConfig.status).toBe("active");
    expect(result.frontDoorPage).toBeDefined();
  });

  it("does not duplicate the front_door page on a second evaluation once already active", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store });
    await useCase.execute(TENANT, { manualOverride: true });

    const second = await useCase.execute(TENANT); // no manualOverride this time — already-active short-circuit

    expect(second.activated).toBe(false);
    expect(store.state.pages.filter((p) => p.kind === "front_door")).toHaveLength(1);
  });

  it("creates the front_door page with the exact spec-required slug, title, and field defaults", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store });

    const result = await useCase.execute(TENANT, { manualOverride: true });

    // Exact values, not just presence — FR7's SINGLE front_door page has a
    // fixed shape (spec-wiki.md "Go-live readiness"), not whatever the
    // adapter happens to default to.
    expect(result.frontDoorPage).toMatchObject({
      slug: "front-door",
      title: "Home",
      kind: "front_door",
      memberEntityIds: [],
      sidebarPath: "",
      status: "published",
      origin: "reconciled",
    });
  });

  it("short-circuits an already-active tenant without reading observations or calling activateTenant again", async () => {
    const store = createFakeStructureStore();
    // Seeded directly as already-active — never went through this use case's
    // own activation flip — so any observation-window read or activateTenant
    // call below would be entirely this evaluation's own doing.
    seedTenantConfig(store.state, TENANT, { status: "active" });
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store });

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(false);
    expect(result.tenantConfig.status).toBe("active");
    // The documented reason for this short-circuit (see file header comment)
    // is to avoid the wasted Inventory-derived observation read/compute —
    // that's the actual contract under test here, not an incidental detail.
    expect(store.listObservations).not.toHaveBeenCalled();
    expect(store.activateTenant).not.toHaveBeenCalled();
  });

  it("stays go-live-pending using DEFAULT_MIN_STABLE_RUNS when config is omitted entirely", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    // One fewer observation than DEFAULT_MIN_STABLE_RUNS + 1 requires.
    for (let i = 0; i < DEFAULT_MIN_STABLE_RUNS; i++) {
      seedRun(store, `r${i}`, `2026-07-0${i + 1}T00:00:00Z`, ["a", "b"]);
    }
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store }); // no config at all

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(false);
    expect(result.tenantConfig.status).toBe("go-live-pending");
  });

  it("activates using DEFAULT_MIN_STABLE_RUNS and DEFAULT_MAX_DRIFT_PCT when config is omitted entirely", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    // Exactly DEFAULT_MIN_STABLE_RUNS + 1 identical (zero-drift) observations.
    for (let i = 0; i < DEFAULT_MIN_STABLE_RUNS + 1; i++) {
      seedRun(store, `r${i}`, `2026-07-0${i + 1}T00:00:00Z`, ["a", "b"]);
    }
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store }); // no config at all

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(true);
    expect(result.tenantConfig.status).toBe("active");
  });

  it("treats drift exactly equal to maxDriftPct as NOT stable (strict '<' boundary, not '<=')", async () => {
    const store = createFakeStructureStore();
    seedTenantConfig(store.state, TENANT, { status: "go-live-pending" });
    // minStableRuns: 1 -> needs exactly 2 rows, one pairing. Older run has
    // top-level slugs {a}, newer has {a, b}: union size 2, 1 of 2 changed ->
    // driftFraction * 100 === 50 exactly, matching maxDriftPct === 50.
    seedRun(store, "r2", "2026-07-02T00:00:00Z", ["a", "b"]);
    seedRun(store, "r1", "2026-07-01T00:00:00Z", ["a"]);
    const useCase = new EvaluateGoLiveReadiness({ structureStore: store, config: { minStableRuns: 1, maxDriftPct: 50 } });

    const result = await useCase.execute(TENANT);

    expect(result.activated).toBe(false);
    expect(result.tenantConfig.status).toBe("go-live-pending");
  });
});
