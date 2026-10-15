import { describe, expect, it } from "vitest";

import { parseIterativeScan, resolveEfSearch } from "./ann-settings.js";

describe("resolveEfSearch", () => {
  it("returns the configured value when it already covers the limit", () => {
    expect(resolveEfSearch(100, 50)).toBe(100);
  });

  it("clamps up to the limit", () => {
    expect(resolveEfSearch(40, 150)).toBe(150);
  });

  it("caps at 1000 even when the limit is larger", () => {
    expect(resolveEfSearch(500, 5000)).toBe(1000);
  });

  it.each([0, -1, 1001, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s", (bad) => {
    expect(() => resolveEfSearch(bad, 10)).toThrow(/hnsw\.ef_search/);
  });

  it("accepts both bounds", () => {
    expect(resolveEfSearch(1, 1)).toBe(1);
    expect(resolveEfSearch(1000, 10)).toBe(1000);
  });
});

describe("parseIterativeScan", () => {
  it.each(["off", "relaxed_order", "strict_order"])("accepts %s", (mode) => {
    expect(parseIterativeScan(mode)).toBe(mode);
  });

  it.each(["", "on", "RELAXED_ORDER", "strict", "off; DROP TABLE x"])("rejects %j", (bad) => {
    expect(() => parseIterativeScan(bad)).toThrow(/hnsw\.iterative_scan/);
  });
});
