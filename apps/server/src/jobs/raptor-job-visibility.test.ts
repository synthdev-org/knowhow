import { describe, expect, it, vi } from "vitest";

import { createRaptorJobVisibility, RAPTOR_RUN_LOG_PREFIX, RAPTOR_TENANT_ERROR_LOG_PREFIX } from "./raptor-job-visibility.js";

function setup(logger?: Partial<Record<"info" | "warn" | "error", (m: string) => void>>) {
  const lines = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const v = createRaptorJobVisibility(
    {
      info: logger?.info ?? ((m) => lines.info.push(m)),
      warn: logger?.warn ?? ((m) => lines.warn.push(m)),
      error: logger?.error ?? ((m) => lines.error.push(m)),
    },
    () => new Date("2026-10-14T00:00:00Z"),
  );
  return { v, lines };
}

describe("createRaptorJobVisibility", () => {
  it("logs info for zero created and zero failures (empty corpus)", async () => {
    const { v, lines } = setup();
    await v.wrap({ execute: async () => ({ levelsBuilt: [], summariesCreated: 0 }) }).execute("t1");
    expect(lines.info).toHaveLength(1);
    expect(lines.info[0]).toContain(`${RAPTOR_RUN_LOG_PREFIX} tenant=t1`);
    expect(lines.info[0]).toContain("failures=0");
    expect(lines.error).toHaveLength(0);
  });

  it("logs error for zero created with failures (the emptied-set case)", async () => {
    const { v, lines } = setup();
    const w = v.wrap({
      execute: async () => {
        v.onClusterFailure(0, new Error("provider down"));
        v.onClusterFailure(0, new Error("provider down"));
        return { levelsBuilt: [], summariesCreated: 0 };
      },
    });
    await w.execute("t1");
    expect(lines.error).toHaveLength(1);
    expect(lines.error[0]).toContain("failures=2");
  });

  it("logs warn for partial success", async () => {
    const { v, lines } = setup();
    await v
      .wrap({
        execute: async () => {
          v.onClusterFailure(1, new Error("x"));
          return { levelsBuilt: [0], summariesCreated: 3 };
        },
      })
      .execute("t1");
    expect(lines.warn.some((l) => l.startsWith(RAPTOR_RUN_LOG_PREFIX) && l.includes("failures=1"))).toBe(true);
    expect(lines.error).toHaveLength(0);
  });

  it("attributes the right tenant across sequential tenants and resets failures", async () => {
    const { v, lines } = setup();
    const w = v.wrap({
      execute: async (t) => {
        if (t === "a") v.onClusterFailure(0, new Error("x"));
        return { levelsBuilt: [0], summariesCreated: 1 };
      },
    });
    await w.execute("a");
    await w.execute("b");
    expect(lines.warn.find((l) => l.startsWith(RAPTOR_RUN_LOG_PREFIX))).toContain("tenant=a");
    expect(lines.info[0]).toContain("tenant=b");
    expect(lines.info[0]).toContain("failures=0");
  });

  it("resets state after a rejecting execute and rethrows", async () => {
    const { v, lines } = setup();
    const w = v.wrap({
      execute: async (t) => {
        if (t === "a") {
          v.onClusterFailure(0, new Error("x"));
          throw new Error("boom");
        }
        return { levelsBuilt: [0], summariesCreated: 1 };
      },
    });
    await expect(w.execute("a")).rejects.toThrow("boom");
    await w.execute("b");
    expect(lines.info[0]).toContain("tenant=b");
    expect(lines.info[0]).toContain("failures=0");
  });

  it("takes a defined branch (warn) for a malformed result", async () => {
    const { v, lines } = setup();
    await v.wrap({ execute: async () => "nope" }).execute("t1");
    expect(lines.warn[0]).toContain("malformed result");
  });

  it("onTenantError logs at error level with its own prefix", () => {
    const { v, lines } = setup();
    v.onTenantError("t1", new Error("rejected"));
    expect(lines.error[0]).toContain(RAPTOR_TENANT_ERROR_LOG_PREFIX);
    expect(lines.error[0]).not.toContain(RAPTOR_RUN_LOG_PREFIX);
  });

  it("a throwing logger never escapes onTenantError, onClusterFailure or wrap", async () => {
    const throwing = vi.fn(() => {
      throw new Error("logger down");
    });
    const { v } = setup({ info: throwing, warn: throwing, error: throwing });
    expect(() => v.onTenantError("t", new Error("x"))).not.toThrow();
    expect(() => v.onClusterFailure(0, new Error("x"))).not.toThrow();
    await expect(v.wrap({ execute: async () => ({ levelsBuilt: [], summariesCreated: 0 }) }).execute("t")).resolves.toBeDefined();
  });

  it("excludes cause and truncates the message", () => {
    const { v, lines } = setup();
    const err = new Error("m".repeat(1000), { cause: "SECRET-CAUSE-CONTENT" });
    v.onTenantError("t1", err);
    expect(lines.error[0]).not.toContain("SECRET-CAUSE-CONTENT");
    expect(lines.error[0]!.length).toBeLessThan(500);
  });
});

describe("createRaptorJobVisibility metrics", () => {
  function withMetrics() {
    const runs: Array<[string, string, number | undefined]> = [];
    const successes: Array<[string, number]> = [];
    const v = createRaptorJobVisibility(
      { info: () => {}, warn: () => {}, error: () => {} },
      () => new Date("2026-10-14T00:00:00Z"),
      {
        recordRun: (t, o, d) => runs.push([t, o, d]),
        recordSuccess: (t, s) => successes.push([t, s]),
      },
    );
    return { v, runs, successes };
  }

  it("records ok and stamps last-success for a clean run", async () => {
    const { v, runs, successes } = withMetrics();
    await v.wrap({ execute: async () => ({ levelsBuilt: [0], summariesCreated: 2 }) }).execute("t1");
    expect(runs).toEqual([["t1", "ok", 0]]);
    expect(successes).toEqual([["t1", Date.parse("2026-10-14T00:00:00Z") / 1000]]);
  });

  it("records emptied without stamping last-success", async () => {
    const { v, runs, successes } = withMetrics();
    await v
      .wrap({
        execute: async () => {
          v.onClusterFailure(0, new Error("x"));
          return { levelsBuilt: [], summariesCreated: 0 };
        },
      })
      .execute("t1");
    expect(runs[0]?.[1]).toBe("emptied");
    expect(successes).toHaveLength(0);
  });

  it("records partial and stamps last-success", async () => {
    const { v, runs, successes } = withMetrics();
    await v
      .wrap({
        execute: async () => {
          v.onClusterFailure(1, new Error("x"));
          return { levelsBuilt: [0], summariesCreated: 3 };
        },
      })
      .execute("t1");
    expect(runs[0]?.[1]).toBe("partial");
    expect(successes).toHaveLength(1);
  });

  it("records malformed results and rejected tenant errors", async () => {
    const { v, runs, successes } = withMetrics();
    await v.wrap({ execute: async () => "nope" }).execute("t1");
    v.onTenantError("t2", new Error("boom"));
    expect(runs).toEqual([
      ["t1", "malformed", 0],
      ["t2", "rejected", undefined],
    ]);
    expect(successes).toHaveLength(0);
  });

  it("never lets a throwing metrics hook break the run", async () => {
    const v = createRaptorJobVisibility({ info: () => {}, warn: () => {}, error: () => {} }, undefined, {
      recordRun: () => {
        throw new Error("exporter down");
      },
      recordSuccess: () => {
        throw new Error("exporter down");
      },
    });
    await expect(v.wrap({ execute: async () => ({ levelsBuilt: [], summariesCreated: 0 }) }).execute("t1")).resolves.toBeDefined();
    expect(() => v.onTenantError("t1", new Error("x"))).not.toThrow();
  });
});
