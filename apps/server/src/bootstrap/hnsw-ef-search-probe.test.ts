import { describe, expect, it, vi } from "vitest";

import { makeDenseArmRecorder, probeEfSearch, probeIterativeScan } from "./hnsw-ef-search-probe.js";

describe("probeEfSearch", () => {
  it("returns undefined without touching the pool when unset", async () => {
    const query = vi.fn();
    expect(await probeEfSearch({ query }, undefined)).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("keeps the configured value when the probe succeeds", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ "hnsw.ef_search": "40" }] });
    const log = vi.fn();
    expect(await probeEfSearch({ query }, 100, log)).toBe(100);
    expect(query).toHaveBeenCalledWith("SELECT '[1]'::vector, current_setting('hnsw.ef_search')");
    expect(log).not.toHaveBeenCalled();
  });

  it("logs once with error name only and runs as unset when the probe throws", async () => {
    const err = new Error("unrecognized configuration parameter secret-detail");
    err.name = "DatabaseError";
    const log = vi.fn();
    expect(await probeEfSearch({ query: vi.fn().mockRejectedValue(err) }, 100, log)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![1]).toEqual({ errorName: "DatabaseError" });
  });
});

describe("probeIterativeScan", () => {
  it.each([undefined, "off"] as const)("is inert without touching the pool for %s", async (configured) => {
    const query = vi.fn();
    expect(await probeIterativeScan({ query }, configured)).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("keeps the mode when the probe succeeds", async () => {
    const query = vi.fn().mockResolvedValue({});
    expect(await probeIterativeScan({ query }, "relaxed_order")).toBe("relaxed_order");
    expect(query).toHaveBeenCalledWith("SELECT '[1]'::vector, current_setting('hnsw.iterative_scan')");
  });

  it("drops the knob and logs once (error name only) on pgvector < 0.8", async () => {
    const err = new Error('unrecognized configuration parameter "hnsw.iterative_scan"');
    err.name = "DatabaseError";
    const log = vi.fn();
    expect(await probeIterativeScan({ query: vi.fn().mockRejectedValue(err) }, "strict_order", log)).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("INDEXING_HNSW_ITERATIVE_SCAN");
    expect(log.mock.calls[0]![1]).toEqual({ errorName: "DatabaseError" });
  });
});

describe("makeDenseArmRecorder", () => {
  it("records duration always and counts only short returns, labeled by shape", () => {
    const record = vi.fn();
    const add = vi.fn();
    const rec = makeDenseArmRecorder({ record }, { add });
    rec({ rows: 50, limit: 50, shape: "ann", durationMs: 7 });
    expect(add).not.toHaveBeenCalled();
    rec({ rows: 3, limit: 50, shape: "default", durationMs: 9 });
    rec({ rows: 1, limit: 50, shape: "strict", durationMs: 30 });
    expect(record).toHaveBeenCalledWith(30, { shape: "strict" });
    expect(record).toHaveBeenCalledTimes(3);
    expect(add).toHaveBeenCalledWith(1, { shape: "default" });
  });
});
