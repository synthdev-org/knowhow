// INDEXING_HNSW_EF_SEARCH parsing (docs/plans/plan-workstream-5.md A1/Phase 3).
import { afterEach, describe, expect, it } from "vitest";

import { loadIndexingConfig } from "./indexing.config.js";

afterEach(() => {
  delete process.env.INDEXING_HNSW_EF_SEARCH;
  delete process.env.INDEXING_HNSW_ITERATIVE_SCAN;
});

describe("loadIndexingConfig hnswEfSearch (INDEXING_HNSW_EF_SEARCH)", () => {
  it("is undefined when unset", () => {
    expect(loadIndexingConfig().hnswEfSearch).toBeUndefined();
  });

  it("parses a valid integer", () => {
    process.env.INDEXING_HNSW_EF_SEARCH = "100";
    expect(loadIndexingConfig().hnswEfSearch).toBe(100);
  });

  it.each(["abc", "1.5", "0", "-3", "1001"])("fails startup on %s", (raw) => {
    process.env.INDEXING_HNSW_EF_SEARCH = raw;
    expect(() => loadIndexingConfig()).toThrow(/INDEXING_HNSW_EF_SEARCH/);
  });
});

describe("loadIndexingConfig hnswIterativeScan (INDEXING_HNSW_ITERATIVE_SCAN)", () => {
  it("is undefined when unset or off", () => {
    expect(loadIndexingConfig().hnswIterativeScan).toBeUndefined();
    process.env.INDEXING_HNSW_ITERATIVE_SCAN = "off";
    expect(loadIndexingConfig().hnswIterativeScan).toBeUndefined();
  });

  it.each(["relaxed_order", "strict_order"])("parses %s", (raw) => {
    process.env.INDEXING_HNSW_ITERATIVE_SCAN = raw;
    expect(loadIndexingConfig().hnswIterativeScan).toBe(raw);
  });

  it.each(["on", "true", "Relaxed_Order", "strict"])("fails startup on %s", (raw) => {
    process.env.INDEXING_HNSW_ITERATIVE_SCAN = raw;
    expect(() => loadIndexingConfig()).toThrow(/INDEXING_HNSW_ITERATIVE_SCAN/);
  });
});
