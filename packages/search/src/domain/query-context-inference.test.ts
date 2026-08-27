// Unit tests for the query-context inference merge (Decision D3, Assumption
// A8, docs/plans/plan-context-intelligence.md WP5) — the pure function
// implementing A8's four rules. Rules 3/4 (cursor-less-only,
// cursor-carried) are structural properties of WHEN search/app calls this
// function, not of the function itself, and are covered by
// search.test.ts's cursor-continuation suite instead.

import { describe, expect, it } from "vitest";

import { mergeInferredQueryContext } from "./query-context-inference.js";

describe("mergeInferredQueryContext — includeExpired/includePastExpired resolution", () => {
  it("resolves an omitted includeExpired to false when there is no inference", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: undefined,
    });

    expect(result.includeExpired).toBe(false);
    expect(result.includePastExpired).toBe(false);
  });

  it("rule 1 (past-only): an omitted includeExpired plus an inferred historical marker widens includePastExpired, never includeExpired itself", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: { historical: true },
    });

    expect(result.includeExpired).toBe(false); // never set by inference
    expect(result.includePastExpired).toBe(true);
  });

  it("rule 2 (caller-omitted-only): an explicit includeExpired: true disables the widening even with historical inferred", () => {
    const result = mergeInferredQueryContext({
      includeExpired: true,
      components: undefined,
      inferredContext: { historical: true },
    });

    expect(result.includeExpired).toBe(true);
    expect(result.includePastExpired).toBe(false);
  });

  it("rule 2 (caller-omitted-only): an explicit includeExpired: false disables the widening even with historical inferred", () => {
    const result = mergeInferredQueryContext({
      includeExpired: false,
      components: undefined,
      inferredContext: { historical: true },
    });

    expect(result.includeExpired).toBe(false);
    expect(result.includePastExpired).toBe(false);
  });

  it("no widening when historical was not inferred, even though includeExpired was omitted", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: { components: ["billing"] },
    });

    expect(result.includePastExpired).toBe(false);
  });

  it("no widening when there was no inference attempt at all (inferredContext undefined)", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: undefined,
    });

    expect(result.includePastExpired).toBe(false);
  });
});

describe("mergeInferredQueryContext — components resolution", () => {
  it("uses the caller's components verbatim when supplied, ignoring any inferred components", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: ["auth"],
      inferredContext: { components: ["billing"] },
    });

    expect(result.components).toEqual(["auth"]);
    expect(result.componentsInferred).toBe(false);
  });

  it("uses inferred components when the caller supplied none (components undefined)", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: { components: ["billing"] },
    });

    expect(result.components).toEqual(["billing"]);
    expect(result.componentsInferred).toBe(true);
  });

  it("uses inferred components when the caller supplied an empty array (treated as 'none', same as RankingPolicy's own neutral rule)", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: [],
      inferredContext: { components: ["billing"] },
    });

    expect(result.components).toEqual(["billing"]);
    expect(result.componentsInferred).toBe(true);
  });

  it("resolves to undefined when neither the caller nor inference supplied components", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: undefined,
    });

    expect(result.components).toBeUndefined();
    expect(result.componentsInferred).toBe(false);
  });

  it("resolves to undefined when inference supplied an empty components array", () => {
    const result = mergeInferredQueryContext({
      includeExpired: undefined,
      components: undefined,
      inferredContext: { components: [] },
    });

    expect(result.components).toBeUndefined();
    expect(result.componentsInferred).toBe(false);
  });

  it("components resolution is independent of the includeExpired rules — an explicit includeExpired: true still allows inferred components", () => {
    const result = mergeInferredQueryContext({
      includeExpired: true,
      components: undefined,
      inferredContext: { components: ["billing"], historical: true },
    });

    expect(result.components).toEqual(["billing"]);
    expect(result.componentsInferred).toBe(true);
    expect(result.includePastExpired).toBe(false); // still gated off by rule 2
  });
});
