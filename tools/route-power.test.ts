import { describe, expect, it } from "vitest";

import { estimateRoute, formatPowerTable, pairArtifacts, parseArgs, powerTable, sampleSd } from "./route-power.js";

const q = (id: string, ndcgAt10: number, route?: string) => ({ id, ndcgAt10, reciprocalRank: ndcgAt10, ...(route ? { route } : {}) });

describe("estimateRoute", () => {
  it("routes a short keyword query to lookup", () => {
    expect(estimateRoute("retention policy")).toBe("lookup");
  });
  it("never routes a symbol-like query to lookup", () => {
    expect(estimateRoute("Search::execute")).toBe("standard");
  });
  it("never routes a question-shaped query to lookup", () => {
    expect(estimateRoute("what is retention")).toBe("standard");
  });
  it("routes 5-token queries to standard", () => {
    expect(estimateRoute("retention policy for audit logs")).toBe("standard");
  });
  it("routes a multi-hop marker to complex", () => {
    expect(estimateRoute("hnsw versus ivfflat")).toBe("complex");
  });
  it("routes 12+ tokens to complex", () => {
    expect(estimateRoute("one two three four five six seven eight nine ten eleven twelve")).toBe("complex");
  });
  it("routes more than one question mark to complex", () => {
    expect(estimateRoute("why? how?")).toBe("complex");
  });
});

describe("sampleSd", () => {
  it("is 0 below two points", () => {
    expect(sampleSd([1])).toBe(0);
  });
  it("uses n-1", () => {
    expect(sampleSd([0, 2])).toBeCloseTo(Math.SQRT2, 10);
  });
});

describe("pairArtifacts", () => {
  const text = new Map([["a", "retention policy"], ["b", "hnsw versus ivfflat"]]);
  it("joins by id, computes on-minus-off, and routes from the query text", () => {
    const d = pairArtifacts([q("a", 0.5), q("b", 1)], [q("a", 0.75), q("b", 0.5)], text);
    expect(d.deltas).toEqual([
      { id: "a", route: "lookup", ndcgDelta: 0.25, mrrDelta: 0.25 },
      { id: "b", route: "complex", ndcgDelta: -0.5, mrrDelta: -0.5 },
    ]);
  });
  it("prefers the artifact's own route", () => {
    expect(pairArtifacts([q("a", 0, "complex")], [q("a", 1, "complex")], text).deltas[0]?.route).toBe("complex");
  });
  it("lists ids present on one side only, never drops them silently", () => {
    const d = pairArtifacts([q("a", 0), q("x", 0)], [q("a", 0), q("y", 0)], text);
    expect(d.missing.sort()).toEqual(["x", "y"]);
    expect(d.deltas).toHaveLength(1);
  });
  it("throws when no route can be determined", () => {
    expect(() => pairArtifacts([q("z", 0)], [q("z", 0)], text)).toThrow(/no route/);
  });
});

describe("powerTable", () => {
  const diff = {
    missing: [],
    deltas: [0, 0.2, 0, 0.2].map((ndcgDelta, i) => ({ id: String(i), route: "lookup" as const, ndcgDelta, mrrDelta: 0 })),
  };
  it("gives the known MDE, CI half-width and n_required for a known SD and n", () => {
    const sd = sampleSd([0, 0.2, 0, 0.2]);
    const row = powerTable([diff])[0]!;
    expect(row.n).toBe(4);
    expect(row.ciHalfWidth).toBeCloseTo((1.96 * sd) / 2, 10);
    expect(row.mde).toBeCloseTo((2.8 * sd) / 2, 10);
    expect(row.nRequired["0.01"]).toBe(Math.ceil((2.8 * sd / 0.01) ** 2));
  });
  it("uses the larger SD across pairs", () => {
    const flat = { missing: [], deltas: [0, 0, 0, 0].map((ndcgDelta, i) => ({ id: String(i), route: "lookup" as const, ndcgDelta, mrrDelta: 0 })) };
    expect(powerTable([flat, diff])[0]?.sd).toBeCloseTo(sampleSd([0, 0.2, 0, 0.2]), 10);
  });
  it("reports an empty route as infinitely unresolvable", () => {
    expect(powerTable([diff])[2]?.mde).toBe(Number.POSITIVE_INFINITY);
  });
  it("formats one line per route", () => {
    expect(formatPowerTable(powerTable([diff])).split("\n")).toHaveLength(4);
  });
});

describe("pairArtifacts route differing between arms", () => {
  it("excludes and lists a query whose recorded route differs between arms", () => {
    const d = pairArtifacts([q("a", 0.5, "lookup"), q("b", 0.5, "lookup")], [q("a", 0.6, "standard"), q("b", 0.7, "lookup")], new Map());
    expect(d.routeMismatches).toEqual(["a"]);
    expect(d.deltas.map((x) => x.id)).toEqual(["b"]);
  });
});

describe("parseArgs", () => {
  it("parses repeated --pair and --queries", () => {
    expect(parseArgs(["--pair", "a,b", "--pair", "c,d", "--queries", "q.json"])).toEqual({
      pairs: [["a", "b"], ["c", "d"]],
      queriesPath: "q.json",
    });
  });
  it("rejects missing pair, malformed pair, valueless and unknown flags", () => {
    expect(() => parseArgs([])).toThrow(/--pair is required/);
    expect(() => parseArgs(["--pair", "a"])).toThrow(/expects/);
    expect(() => parseArgs(["--pair"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--bogus", "x"])).toThrow(/unrecognized/);
  });
});
