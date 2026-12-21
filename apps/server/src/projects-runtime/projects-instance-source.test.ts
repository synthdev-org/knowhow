import { describe, expect, it, vi } from "vitest";

import { ProjectsConnectorInstanceSource, toInstanceConfigs, DEFAULT_PROJECT_SCHEDULE } from "./projects-instance-source.js";
import { projectSource, T1, T2 } from "./test-support.js";

function harness(script: Array<ReturnType<typeof projectSource>[] | Error>, ttlMs = 30_000) {
  let now = 1_000_000;
  let calls = 0;
  const metrics = { activeSources: vi.fn(), refreshFailed: vi.fn() };
  const source = new ProjectsConnectorInstanceSource({
    listActive: async () => {
      const step = script[Math.min(calls++, script.length - 1)]!;
      if (step instanceof Error) throw step;
      return step;
    },
    now: () => now,
    ttlMs,
    metrics,
  });
  return { source, metrics, advance: (ms: number) => (now += ms), calls: () => calls };
}

describe("toInstanceConfigs", () => {
  it("makes one instance per project and source type, keyed project-<id>-<source>, containers carrying the source's own context", () => {
    const out = toInstanceConfigs(
      [projectSource({ containerKey: "a", scopes: ["x"], trustTier: 1, sensitivity: "restricted" }), projectSource({ containerKey: "b" }), projectSource({ containerKey: "c", projectId: "p2", tenantId: T2 })],
      DEFAULT_PROJECT_SCHEDULE,
    );
    expect(out.map((i) => [i.connectorInstance, i.tenantId, i.containers.map((c) => c.containerKey)])).toEqual([
      ["project-p1-code", T1, ["a", "b"]],
      ["project-p2-code", T2, ["c"]],
    ]);
    expect(out[0]!.containers[0]).toMatchObject({ contextDefaultsOverride: { scopes: ["x"], trustTier: 1, sensitivity: "restricted" }, ...DEFAULT_PROJECT_SCHEDULE });
  });

  it("is empty for no sources", () => expect(toInstanceConfigs([], DEFAULT_PROJECT_SCHEDULE)).toEqual([]));
});

describe("ProjectsConnectorInstanceSource caching", () => {
  it("reads once within the TTL and again after it", async () => {
    const h = harness([[projectSource({ containerKey: "a" })], [projectSource({ containerKey: "a" }), projectSource({ containerKey: "b" })]]);
    expect((await h.source.list())[0]!.containers).toHaveLength(1);
    h.advance(29_999);
    expect((await h.source.list())[0]!.containers).toHaveLength(1);
    expect(h.calls()).toBe(1);
    h.advance(1);
    expect((await h.source.list())[0]!.containers).toHaveLength(2);
    expect(h.calls()).toBe(2);
    expect(h.metrics.activeSources).toHaveBeenLastCalledWith(2);
  });

  it("invalidate forces the next read to go to the store", async () => {
    const h = harness([[projectSource({ containerKey: "a" })], []]);
    await h.source.list();
    h.source.invalidate();
    expect(await h.source.list()).toEqual([]);
  });

  it("coalesces concurrent refreshes into one read", async () => {
    const h = harness([[projectSource({ containerKey: "a" })]]);
    await Promise.all([h.source.list(), h.source.activeSources(), h.source.list()]);
    expect(h.calls()).toBe(1);
  });

  it("a refresh that started before a write does not cache its pre-write answer", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;
    const source = new ProjectsConnectorInstanceSource({
      listActive: async () => {
        if (call++ === 0) {
          await gate;
          return [projectSource({ containerKey: "old" })];
        }
        return [projectSource({ containerKey: "new" })];
      },
      now: () => 0,
      ttlMs: 30_000,
    });
    const first = source.activeSources();
    source.invalidate(); // a project write lands while the first read is in flight
    release();
    await first;
    expect((await source.activeSources()).map((s) => s.containerKey)).toEqual(["new"]);
  });

  it("a read after invalidate does not join the pre-write in-flight refresh", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;
    const source = new ProjectsConnectorInstanceSource({
      listActive: async () => {
        if (call++ === 0) {
          await gate;
          return [projectSource({ containerKey: "old" })];
        }
        return [projectSource({ containerKey: "new" })];
      },
      now: () => 0,
      ttlMs: 30_000,
    });
    const first = source.activeSources();
    source.invalidate();
    expect((await source.list()).map((i) => i.containers[0]!.containerKey)).toEqual(["new"]);
    release();
    await first;
    // the stale refresh finishing must not clobber the fresh inflight/cache bookkeeping
    expect((await source.activeSources()).map((s) => s.containerKey)).toEqual(["new"]);
    expect(call).toBe(2);
  });

  it("a failed refresh serves the last read and counts, never an empty list", async () => {
    const h = harness([[projectSource({ containerKey: "a" })], new Error("db down")]);
    await h.source.list();
    h.advance(31_000);
    const out = await h.source.list();
    expect(out[0]!.containers.map((c) => c.containerKey)).toEqual(["a"]);
    expect(h.metrics.refreshFailed).toHaveBeenCalledOnce();
  });

  it("a failure after invalidate (no cache) rejects, so the runtime falls back to env", async () => {
    const h = harness([[projectSource({ containerKey: "a" })], new Error("db down")]);
    await h.source.list();
    h.source.invalidate();
    // stale was dropped by invalidate: the safe answer is an error, not a pre-write list
    await expect(h.source.list()).rejects.toThrow("db down");
  });

  it("a cold failure rejects", async () => {
    const h = harness([new Error("cold")]);
    await expect(h.source.list()).rejects.toThrow("cold");
    expect(h.metrics.refreshFailed).toHaveBeenCalledOnce();
  });
});

import { countExpiringPats, PAT_WARNING_DAYS } from "./projects-instance-source.js";

describe("countExpiringPats (projects_pat_expiring)", () => {
  const now = Date.parse("2026-06-01T00:00:00Z");
  const pat = (expires: unknown, auth = "pat") => projectSource({ containerKey: `k${Math.random()}`, config: { auth, patExpiresAt: expires, repo: "a/b", branch: "main" } });
  const inDays = (d: number) => new Date(now + d * 86_400_000).toISOString();

  it("counts tokens expiring inside the window, and ones already expired", () => {
    expect(countExpiringPats([pat(inDays(1)), pat(inDays(PAT_WARNING_DAYS)), pat(inDays(-3))], now)).toBe(3);
  });

  it("does not count far-off, absent, malformed or non-token sources", () => {
    expect(countExpiringPats([pat(inDays(PAT_WARNING_DAYS + 1)), pat(undefined), pat(12345), pat(inDays(1), "app")], now)).toBe(0);
  });
});

describe("ProjectsConnectorInstanceSource: types this process cannot run (flag turned off after sources existed)", () => {
  const mixed = [projectSource({ containerKey: "a" }), projectSource({ containerKey: "C0123456789", source: "slack", projectId: "p1" }), projectSource({ containerKey: "DEV", source: "confluence" })];
  const make = (supportedSources?: ReadonlySet<string>) => new ProjectsConnectorInstanceSource({ listActive: async () => mixed, now: () => 0, ttlMs: 1, supportedSources });

  it("schedules only supported types, so an unregistered type never churns in 'no configured instance' quarantine", async () => {
    expect((await make(new Set(["code"])).list()).map((i) => i.source)).toEqual(["code"]);
    expect((await make(new Set(["code", "slack"])).list()).map((i) => i.source)).toEqual(["code", "slack"]);
  });

  it("with no restriction every type is scheduled (unchanged behaviour)", async () => {
    expect((await make().list()).map((i) => i.source)).toEqual(["code", "slack", "confluence"]);
  });

  it("activeSources still lists them: the policy tier and the status screen read the full set", async () => {
    expect(await make(new Set(["code"])).activeSources()).toHaveLength(3);
  });
});
