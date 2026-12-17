import { afterEach, describe, expect, it, vi } from "vitest";

import { ACTIVITY_CACHE_TTL_MS, ACTIVITY_SOURCE_TIMEOUT_MS, GetActivity, type GetActivityDeps } from "./get-activity.js";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const SNAPSHOT = { lastMinute: 3, lastHour: 10, errorsLastHour: 1, p50Ms: 50, p95Ms: 250 };

function build(overrides: Partial<GetActivityDeps> = {}, clock = { now: () => NOW }) {
  const deps = {
    listSyncActivity: { execute: vi.fn().mockReturnValue([{ connectorInstance: "c", containerKey: "k", source: "confluence", mode: "full", cadence: "fetch", startedAt: "2026-12-17T11:59:00.000Z", pagesDeliveredThisRun: 2 }]) },
    queryActivity: { snapshot: vi.fn().mockReturnValue(SNAPSHOT) },
    getIndexingActivity: { execute: vi.fn().mockResolvedValue({ chunksLastHour: 5, chunksLast24h: 50 }) },
    getUsageSummary: {
      execute: vi.fn().mockResolvedValue([
        { groupKey: "a", inputTokens: 10, outputTokens: 5, costUsd: 0.5, callCount: 2, errorCount: 0 },
        { groupKey: "b", inputTokens: 1, outputTokens: 1, costUsd: 0.25, callCount: 1, errorCount: 0 },
      ]),
    },
    clock,
    ...overrides,
  } as unknown as GetActivityDeps;
  return { deps, uc: new GetActivity(deps) };
}

describe("GetActivity", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is readable by both roles (CASL read Activity)", async () => {
    const { uc } = build();
    await expect(uc.execute({ actingRole: "admin", tenantId: "t1" })).resolves.toBeDefined();
    await expect(uc.execute({ actingRole: "member", tenantId: "t1" })).resolves.toBeDefined();
  });

  it("composes all four blocks and reduces llm usage", async () => {
    const { uc } = build();
    const r = await uc.execute({ actingRole: "member", tenantId: "t1" });
    expect(r).toEqual({
      generatedAt: NOW.toISOString(),
      syncsInFlight: [expect.objectContaining({ connectorInstance: "c", pagesDeliveredThisRun: 2 })],
      queries: SNAPSHOT,
      indexing: { chunksLastHour: 5, chunksLast24h: 50 },
      llm: { callsLastHour: 3, totalTokensLastHour: 17, costLastHour: 0.75 },
    });
  });

  it("passes the tenant to every source and asks for the last hour grouped by provider", async () => {
    const { uc, deps } = build();
    await uc.execute({ actingRole: "admin", tenantId: "t9" });
    expect(deps.listSyncActivity.execute).toHaveBeenCalledWith("t9", NOW);
    expect(deps.queryActivity.snapshot).toHaveBeenCalledWith("t9", NOW);
    expect(deps.getIndexingActivity.execute).toHaveBeenCalledWith("t9", NOW);
    expect(deps.getUsageSummary.execute).toHaveBeenCalledWith("t9", { from: "2026-12-17T11:00:00.000Z", to: NOW.toISOString(), groupBy: "provider" });
  });

  it("nulls only the block whose source rejects, and logs it", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { uc } = build({ getIndexingActivity: { execute: vi.fn().mockRejectedValue(new Error("db")) } });
    const r = await uc.execute({ actingRole: "member", tenantId: "t1" });
    expect(r.indexing).toBeNull();
    expect(r.queries).toEqual(SNAPSHOT);
    expect(spy).toHaveBeenCalledWith("accounts: activity block failed", expect.objectContaining({ tenantId: "t1", block: "indexing" }));
  });

  it("nulls a block whose source throws synchronously", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { uc } = build({ queryActivity: { snapshot: () => { throw new Error("x"); } } });
    expect((await uc.execute({ actingRole: "member", tenantId: "t1" })).queries).toBeNull();
  });

  it("distinguishes no syncs ([]) and no llm rows (cost 0) from failure", async () => {
    const { uc } = build({ listSyncActivity: { execute: vi.fn().mockReturnValue([]) }, getUsageSummary: { execute: vi.fn().mockResolvedValue([]) } });
    const r = await uc.execute({ actingRole: "member", tenantId: "t1" });
    expect(r.syncsInFlight).toEqual([]);
    expect(r.llm).toEqual({ callsLastHour: 0, totalTokensLastHour: 0, costLastHour: 0 });
  });

  it("reports null cost when any row is unpriced", async () => {
    const { uc } = build({ getUsageSummary: { execute: vi.fn().mockResolvedValue([{ groupKey: "a", inputTokens: 1, outputTokens: 1, costUsd: null, callCount: 1, errorCount: 0 }]) } });
    expect((await uc.execute({ actingRole: "member", tenantId: "t1" })).llm?.costLastHour).toBeNull();
  });

  it("times a hung source out after the per-source budget", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { uc } = build({ getIndexingActivity: { execute: () => new Promise(() => undefined) } });
    const p = uc.execute({ actingRole: "member", tenantId: "t1" });
    await vi.advanceTimersByTimeAsync(ACTIVITY_SOURCE_TIMEOUT_MS + 1);
    expect((await p).indexing).toBeNull();
  });

  it("serves a tenant from cache within the TTL, then recomputes", async () => {
    let t = NOW.getTime();
    const { uc, deps } = build({}, { now: () => new Date(t) });
    await uc.execute({ actingRole: "member", tenantId: "t1" });
    await uc.execute({ actingRole: "member", tenantId: "t1" });
    expect(deps.getIndexingActivity.execute).toHaveBeenCalledTimes(1);
    await uc.execute({ actingRole: "member", tenantId: "t2" });
    expect(deps.getIndexingActivity.execute).toHaveBeenCalledTimes(2);
    t += ACTIVITY_CACHE_TTL_MS;
    await uc.execute({ actingRole: "member", tenantId: "t1" });
    expect(deps.getIndexingActivity.execute).toHaveBeenCalledTimes(3);
  });

  it("shares one in-flight computation between concurrent callers", async () => {
    const { uc, deps } = build();
    await Promise.all([uc.execute({ actingRole: "member", tenantId: "t1" }), uc.execute({ actingRole: "admin", tenantId: "t1" })]);
    expect(deps.queryActivity.snapshot).toHaveBeenCalledTimes(1);
  });
});
