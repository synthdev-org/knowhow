import { describe, expect, it } from "vitest";

import { buildCql, decodeCursor, encodeCursor, toCqlDateLiteral } from "./cursor.js";

describe("decodeCursor", () => {
  it("decodes a null cursor (never-synced) to the initial {since:null,start:0} state", () => {
    expect(decodeCursor(null)).toEqual({ since: null, start: 0 });
  });

  it("round-trips a since+start cursor through encode/decode", () => {
    const original = { since: "2026-06-01T10:00:00.000Z", start: 50 };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("round-trips a since:null, in-progress-run cursor (mid-pagination first sync)", () => {
    const original = { since: null, start: 25 };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("throws a clear error for an unparseable cursor string", () => {
    expect(() => decodeCursor("not-json")).toThrow(/unparseable cursor/);
  });

  it("throws a clear error for a well-formed JSON value that isn't a cursor shape", () => {
    expect(() => decodeCursor(JSON.stringify({ foo: "bar" }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error for a JSON primitive (not an object at all)", () => {
    expect(() => decodeCursor(JSON.stringify(5))).toThrow(/malformed cursor/);
  });

  it("throws a clear error for a bare JSON null (typeof null is 'object' but must still be rejected)", () => {
    expect(() => decodeCursor(JSON.stringify(null))).toThrow(/malformed cursor/);
  });

  it("throws a clear error for a cursor object missing the since field", () => {
    expect(() => decodeCursor(JSON.stringify({ start: 0 }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error for a cursor object missing the start field", () => {
    expect(() => decodeCursor(JSON.stringify({ since: null }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when since is present but neither a string nor null (start is otherwise valid)", () => {
    expect(() => decodeCursor(JSON.stringify({ since: 123, start: 5 }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when start is present but not a number (since is otherwise valid)", () => {
    expect(() => decodeCursor(JSON.stringify({ since: null, start: "5" }))).toThrow(/malformed cursor/);
  });

  it("accepts start:0 as a valid number (falsy but not missing)", () => {
    expect(decodeCursor(JSON.stringify({ since: null, start: 0 }))).toEqual({ since: null, start: 0 });
  });
});

describe("toCqlDateLiteral", () => {
  it("truncates a millisecond-precision ISO instant down to Confluence CQL's minute granularity", () => {
    expect(toCqlDateLiteral("2026-06-01T10:15:59.999Z")).toBe("2026-06-01 10:15");
  });

  it("truncates down, never up, at an exact minute boundary", () => {
    expect(toCqlDateLiteral("2026-06-01T10:15:00.000Z")).toBe("2026-06-01 10:15");
  });
});

const spaceContainer = (containerKey: string) => ({ containerKey, mode: "space" as const });
const pageSubtreeContainer = (containerKey: string, rootPageId: string) => ({
  containerKey,
  mode: "page_subtree" as const,
  rootPageId,
});

describe("buildCql", () => {
  it("omits the lastModified clause on a from-scratch (since:null) query", () => {
    const cql = buildCql(spaceContainer("ARCH"), { since: null, start: 0 }, true);

    expect(cql).toBe('space = "ARCH" and type = "page" order by lastModified asc');
  });

  it("adds a minute-truncated lastModified clause once a hi-water mark exists", () => {
    const cql = buildCql(spaceContainer("ARCH"), { since: "2026-06-01T10:15:30.000Z", start: 0 }, true);

    expect(cql).toBe('space = "ARCH" and type = "page" and lastModified >= "2026-06-01 10:15" order by lastModified asc');
  });

  it("never includes a status clause — some Confluence Cloud sites 400 on it; classifyResult filters status client-side instead", () => {
    const incremental = buildCql(spaceContainer("ARCH"), { since: null, start: 0 }, true);
    const full = buildCql(spaceContainer("ARCH"), { since: null, start: 0 }, false);

    expect(incremental).not.toContain("status");
    expect(full).not.toContain("status");
    expect(full).toBe('space = "ARCH" and type = "page" order by lastModified asc');
  });

  it("escapes a double quote in the container key (mode: 'space', regression)", () => {
    const cql = buildCql(spaceContainer('AR"CH'), { since: null, start: 0 }, false);

    expect(cql).toContain('space = "AR\\"CH"');
  });

  it("builds an ancestor-plus-root query for a page_subtree container on an incremental (fetchChanges) fetch, applying since", () => {
    const cql = buildCql(pageSubtreeContainer("42", "100"), { since: "2026-06-01T10:15:30.000Z", start: 0 }, true);

    expect(cql).toBe(
      '(ancestor = "100" or id = "100") and type = "page" and lastModified >= "2026-06-01 10:15" order by lastModified asc',
    );
  });

  it("builds an ancestor-plus-root query for a page_subtree container on a full (fetchAll) fetch, ignoring since", () => {
    const cql = buildCql(pageSubtreeContainer("42", "100"), { since: "2026-06-01T10:15:30.000Z", start: 0 }, false);

    expect(cql).toBe('(ancestor = "100" or id = "100") and type = "page" order by lastModified asc');
  });

  it("escapes a double quote in rootPageId, preventing it from breaking out of the CQL literal (injection regression)", () => {
    const cql = buildCql(pageSubtreeContainer("42", '100" or space = "SECRET'), { since: null, start: 0 }, false);

    expect(cql).toContain('(ancestor = "100\\" or space = \\"SECRET" or id = "100\\" or space = \\"SECRET")');
    expect(cql).not.toContain('or space = "SECRET"');
  });

  it("throws when a page_subtree container is missing rootPageId (defensive — config validation should already have prevented this)", () => {
    expect(() => buildCql({ containerKey: "42", mode: "page_subtree" }, { since: null, start: 0 }, false)).toThrow(
      /has no rootPageId/,
    );
  });
});
