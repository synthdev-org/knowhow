// Phase 0 D5 (docs/plans/plan-phase-0.md §D5) — unit coverage for the
// migration-order derivation (seam L, docs/plans/plan-seams.md). Pure logic,
// no I/O beyond reading the real tools/module-graph.json — belongs at the
// unit layer per docs/rules/rule-testing.md rule 7 ("if nothing real is
// involved, it's a unit test, not integration").

import { describe, expect, it } from "vitest";

import {
  getOrderedModules,
  loadModuleGraph,
  packageDirForModule,
  topologicallySortModules,
  type ModuleGraph,
} from "../bootstrap/migration-order.js";

describe("topologicallySortModules", () => {
  it("orders every module after all of its declared dependencies for the real module graph", () => {
    const graph = loadModuleGraph();
    const order = topologicallySortModules(graph);
    const position = new Map(order.map((name, index) => [name, index]));

    expect(order).toHaveLength(Object.keys(graph).length);

    for (const [name, deps] of Object.entries(graph)) {
      for (const dep of deps) {
        expect(position.get(dep)).toBeLessThan(position.get(name)!);
      }
    }
  });

  it("produces the same order on repeated calls against the same graph (deterministic)", () => {
    const graph = loadModuleGraph();
    expect(topologicallySortModules(graph)).toEqual(topologicallySortModules(graph));
  });

  it("throws a clear error when given an artificially cyclic graph", () => {
    const cyclic: ModuleGraph = {
      a: ["b"],
      b: ["a"],
    };

    expect(() => topologicallySortModules(cyclic)).toThrow(/cycle detected/i);
  });

  it("throws on a longer cycle buried among otherwise-acyclic modules", () => {
    const graph: ModuleGraph = {
      leaf: [],
      x: ["y"],
      y: ["z"],
      z: ["x"],
    };

    expect(() => topologicallySortModules(graph)).toThrow(/cycle detected/i);
  });

  it("names exactly the still-stuck modules in the cycle error, excluding modules already resolved", () => {
    const graph: ModuleGraph = {
      leaf: [],
      m: ["n"],
      n: ["m"],
    };

    let thrown: unknown;
    try {
      topologicallySortModules(graph);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(
      "migration-order: cycle detected in module dependency graph among: m, n. " +
        "spec-modules.md's graph is asserted acyclic — this means the graph passed in is broken.",
    );
  });

  it("treats a module with no declared dependency array the same as one with an explicit empty array", () => {
    const graph = {
      independent: [],
      root: undefined,
    } as unknown as ModuleGraph;

    expect(topologicallySortModules(graph)).toEqual(["independent", "root"]);
  });

  it("orders a multi-tier dependency chain so each tier resolves only after the previous one", () => {
    const graph: ModuleGraph = {
      base: [],
      mid: ["base"],
      top: ["mid"],
      branch: ["base"],
    };

    expect(topologicallySortModules(graph)).toEqual(["base", "branch", "mid", "top"]);
  });
});

describe("packageDirForModule", () => {
  it("maps a connectors- prefixed short name to packages/connectors/<suffix>", () => {
    expect(packageDirForModule("connectors-confluence")).toBe("packages/connectors/confluence");
    expect(packageDirForModule("connectors-runtime")).toBe("packages/connectors/runtime");
  });

  it("maps every other short name to packages/<name>", () => {
    expect(packageDirForModule("tenancy")).toBe("packages/tenancy");
    expect(packageDirForModule("mcp-server")).toBe("packages/mcp-server");
  });
});

describe("getOrderedModules", () => {
  it("includes every module named in tools/module-graph.json exactly once", () => {
    const graph = loadModuleGraph();
    const order = getOrderedModules();

    expect(new Set(order)).toEqual(new Set(Object.keys(graph)));
    expect(order).toHaveLength(Object.keys(graph).length);
  });

  it("places tenancy before every module that declares a dependency on it", () => {
    const graph = loadModuleGraph();
    const order = getOrderedModules();
    const tenancyIndex = order.indexOf("tenancy");

    for (const [name, deps] of Object.entries(graph)) {
      if (deps.includes("tenancy")) {
        expect(order.indexOf(name)).toBeGreaterThan(tenancyIndex);
      }
    }
  });
});
