// Unit tests for the pure cypher-construction/agtype-parsing helpers
// (rule-testing rule 4 — no real AGE connection involved; see
// age-graph-store.integration.test.ts for the one real-AGE suite).

import { describe, expect, it } from "vitest";

import {
  cypherParams,
  InvalidTraversalDepthError,
  parseAgtypeEdgeRels,
  parseAgtypeEdgeTemporalWindows,
  parseAgtypeNumber,
  parseAgtypeScalar,
  parseAgtypeString,
  parseAgtypeStringArray,
  stripAgtypeTypeAnnotations,
  validatedDepthBound,
} from "./kb-graph-cypher.js";

describe("validatedDepthBound", () => {
  it("returns the depth unchanged for every value in the valid range", () => {
    expect(validatedDepthBound(1)).toBe(1);
    expect(validatedDepthBound(5)).toBe(5);
  });

  it("rejects zero, negative, non-integer, and above-bound values", () => {
    expect(() => validatedDepthBound(0)).toThrow(InvalidTraversalDepthError);
    expect(() => validatedDepthBound(-1)).toThrow(InvalidTraversalDepthError);
    expect(() => validatedDepthBound(1.5)).toThrow(InvalidTraversalDepthError);
    expect(() => validatedDepthBound(6)).toThrow(InvalidTraversalDepthError);
  });

  it("includes the exact bound and the offending value in the thrown error message", () => {
    expect(() => validatedDepthBound(0)).toThrow(
      "indexing/adapters/age: traversal depth must be an integer in [1, 5], got 0",
    );
    expect(() => validatedDepthBound(1.5)).toThrow(
      "indexing/adapters/age: traversal depth must be an integer in [1, 5], got 1.5",
    );
  });

  it("sets the error name to InvalidTraversalDepthError", () => {
    expect.assertions(2);
    try {
      validatedDepthBound(0);
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("InvalidTraversalDepthError");
    }
  });
});

describe("cypherParams", () => {
  it("serializes a plain object to JSON text agtype can parse as a map", () => {
    expect(cypherParams({ tenant_id: "t1", entity_id: "e1" })).toBe('{"tenant_id":"t1","entity_id":"e1"}');
  });

  it("serializes an empty rel_filter array as an empty JSON array, not omitted", () => {
    expect(cypherParams({ rel_filter: [] })).toBe('{"rel_filter":[]}');
  });
});

describe("parseAgtypeScalar / parseAgtypeString / parseAgtypeNumber / parseAgtypeStringArray", () => {
  it("parses a JSON-quoted string agtype value into a plain string", () => {
    expect(parseAgtypeScalar('"hello"')).toBe("hello");
    expect(parseAgtypeString('"hello"')).toBe("hello");
  });

  it("parses a bare numeric agtype value into a plain number", () => {
    expect(parseAgtypeScalar("3")).toBe(3);
    expect(parseAgtypeNumber("3")).toBe(3);
  });

  it("parses a JSON array agtype value into a plain string array", () => {
    expect(parseAgtypeStringArray('["calls","depends_on"]')).toEqual(["calls", "depends_on"]);
  });

  it("falls back to the raw trimmed text when the value isn't valid JSON", () => {
    expect(parseAgtypeScalar("  not-json-text  ")).toBe("not-json-text");
  });

  it("treats null/undefined as null, and a non-string input as passed through", () => {
    expect(parseAgtypeScalar(null)).toBeNull();
    expect(parseAgtypeScalar(undefined)).toBeNull();
    expect(parseAgtypeScalar(42)).toBe(42);
  });

  it("returns an empty array from parseAgtypeStringArray for a non-array value", () => {
    expect(parseAgtypeStringArray('"not an array"')).toEqual([]);
  });

  it("stringifies a non-string agtype value via String() rather than returning it as-is", () => {
    // parseAgtypeScalar("3") yields the number 3 (typeof !== "string"), so
    // parseAgtypeString must take the String(value) branch, producing "3" —
    // not the number 3 returned bare.
    expect(parseAgtypeString("3")).toBe("3");
  });

  it("coerces a non-numeric agtype value via Number() rather than returning it as-is", () => {
    // parseAgtypeScalar('"abc"') yields the string "abc" (typeof !== "number"),
    // so parseAgtypeNumber must take the Number(value) branch, producing NaN —
    // not the string "abc" returned bare.
    expect(parseAgtypeNumber('"abc"')).toBeNaN();
  });

  it("stringifies non-string elements of a parsed array rather than returning them as-is", () => {
    expect(parseAgtypeStringArray("[1,2]")).toEqual(["1", "2"]);
  });
});

describe("stripAgtypeTypeAnnotations", () => {
  it("strips ::edge/::vertex/::path composite-type suffixes", () => {
    expect(stripAgtypeTypeAnnotations('[{"id": 1}::edge]')).toBe('[{"id": 1}]');
    expect(stripAgtypeTypeAnnotations('{"id": 1}::vertex')).toBe('{"id": 1}');
    expect(stripAgtypeTypeAnnotations('[{"id": 1}::vertex, {"id": 2}::vertex]::path')).toBe(
      '[{"id": 1}, {"id": 2}]',
    );
  });

  it("leaves text with no type annotations unchanged", () => {
    expect(stripAgtypeTypeAnnotations('[{"id": 1}]')).toBe('[{"id": 1}]');
  });
});

describe("parseAgtypeEdgeRels", () => {
  it("extracts the rel property from each edge in path order", () => {
    const raw = '[{"id": 1, "properties": {"rel": "calls"}}::edge, {"id": 2, "properties": {"rel": "depends_on"}}::edge]';

    expect(parseAgtypeEdgeRels(raw)).toEqual(["calls", "depends_on"]);
  });

  it("returns an empty array for non-string raw input", () => {
    expect(parseAgtypeEdgeRels(undefined)).toEqual([]);
    expect(parseAgtypeEdgeRels(null)).toEqual([]);
    expect(parseAgtypeEdgeRels(42)).toEqual([]);
    expect(parseAgtypeEdgeRels([{ properties: { rel: "calls" } }])).toEqual([]);
  });

  it("returns an empty array for a boxed String object even though it behaves like a string", () => {
    // typeof new String(...) is "object", not "string" — the `typeof raw !==
    // "string"` guard must reject it just like any other non-string, even
    // though String.prototype.replace()/JSON.parse would happily coerce it.
    // eslint-disable-next-line no-new-wrappers
    const boxed = new String('[{"id": 1, "properties": {"rel": "calls"}}::edge]');

    expect(parseAgtypeEdgeRels(boxed)).toEqual([]);
  });

  it("returns an empty array when the text is not valid JSON after stripping annotations", () => {
    expect(parseAgtypeEdgeRels("not json at all")).toEqual([]);
    expect(parseAgtypeEdgeRels('[{"id": 1, "properties": {::edge]')).toEqual([]);
  });

  it("returns an empty array when the parsed value is not an array", () => {
    expect(parseAgtypeEdgeRels('{"id": 1, "properties": {"rel": "calls"}}::edge')).toEqual([]);
    expect(parseAgtypeEdgeRels('"just a string"')).toEqual([]);
  });

  it("stringifies a missing/non-string rel property rather than dropping the edge", () => {
    const raw = '[{"id": 1, "properties": {}}::edge, {"id": 2, "properties": {"rel": 42}}::edge]';

    expect(parseAgtypeEdgeRels(raw)).toEqual(["", "42"]);
  });

  it("treats an edge with no properties field at all as an empty rel, not a thrown error", () => {
    // edge.properties is undefined here (no key), exercising the second `?.`
    // in `edge?.properties?.rel` — without it, `.rel` on undefined throws,
    // which the outer catch would turn into [] for the WHOLE array rather
    // than "" for just this edge.
    const raw = '[{"id": 1}::edge]';

    expect(parseAgtypeEdgeRels(raw)).toEqual([""]);
  });

  it("treats a null edge entry as an empty rel, not a thrown error", () => {
    // edge itself is null here, exercising the first `?.` in
    // `edge?.properties?.rel` — without it, `.properties` on null throws,
    // which the outer catch would turn into [] instead of [""].
    expect(parseAgtypeEdgeRels("[null]")).toEqual([""]);
  });
});

describe("parseAgtypeEdgeTemporalWindows", () => {
  it("extracts effective_from/effective_until/recurrence from each edge in path order", () => {
    const raw =
      '[{"properties": {"effective_from": "2026-01-01T00:00:00Z", "effective_until": "2026-02-01T00:00:00Z", "recurrence": "annual"}}::edge, ' +
      '{"properties": {"effective_from": "2026-03-01T00:00:00Z"}}::edge]';

    expect(parseAgtypeEdgeTemporalWindows(raw)).toEqual([
      { effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: "2026-02-01T00:00:00Z", recurrence: "annual" },
      { effectiveFrom: "2026-03-01T00:00:00Z", effectiveUntil: null, recurrence: null },
    ]);
  });

  it("defaults every field to null when an edge has no temporal properties at all — an edge mirrored before this fix existed", () => {
    const raw = '[{"properties": {"rel": "calls"}}::edge]';

    expect(parseAgtypeEdgeTemporalWindows(raw)).toEqual([{ effectiveFrom: null, effectiveUntil: null, recurrence: null }]);
  });

  it("treats a non-string effective_from/effective_until as null rather than passing it through", () => {
    const raw = '[{"properties": {"effective_from": 42, "effective_until": null}}::edge]';

    expect(parseAgtypeEdgeTemporalWindows(raw)).toEqual([{ effectiveFrom: null, effectiveUntil: null, recurrence: null }]);
  });

  it("treats any recurrence value other than the literal 'annual' as null", () => {
    const raw = '[{"properties": {"recurrence": "monthly"}}::edge]';

    expect(parseAgtypeEdgeTemporalWindows(raw)).toEqual([{ effectiveFrom: null, effectiveUntil: null, recurrence: null }]);
  });

  it("returns an empty array for non-string raw input", () => {
    expect(parseAgtypeEdgeTemporalWindows(undefined)).toEqual([]);
    expect(parseAgtypeEdgeTemporalWindows(null)).toEqual([]);
  });

  it("returns an empty array when the text is not valid JSON after stripping annotations", () => {
    expect(parseAgtypeEdgeTemporalWindows("not json at all")).toEqual([]);
  });

  it("returns an empty array when the parsed value is not an array", () => {
    expect(parseAgtypeEdgeTemporalWindows('{"properties": {}}::edge')).toEqual([]);
  });

  it("treats a null edge entry as all-null fields, not a thrown error", () => {
    expect(parseAgtypeEdgeTemporalWindows("[null]")).toEqual([{ effectiveFrom: null, effectiveUntil: null, recurrence: null }]);
  });
});
