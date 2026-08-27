import { describe, expect, it } from "vitest";

import { decodeCursor, encodeCursor } from "./cursor.js";

describe("decodeCursor", () => {
  it("decodes a null cursor (never-synced) to the initial {since:null,page:1} state", () => {
    expect(decodeCursor(null)).toEqual({ since: null, page: 1 });
  });

  it("round-trips a since+page cursor through encode/decode", () => {
    const original = { since: "2026-06-01T10:00:00.000Z", page: 4 };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("round-trips a since:null, in-progress-run cursor (mid-pagination first sync)", () => {
    const original = { since: null, page: 3 };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("throws a clear error for an unparseable cursor string", () => {
    expect(() => decodeCursor("not-json")).toThrow(/unparseable cursor/);
  });

  it("throws a clear error for a well-formed JSON value that isn't a cursor shape", () => {
    expect(() => decodeCursor(JSON.stringify({ foo: "bar" }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the parsed cursor is not an object (a bare JSON string)", () => {
    expect(() => decodeCursor(JSON.stringify("hello"))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the parsed cursor is a bare JSON number", () => {
    expect(() => decodeCursor("42")).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the parsed cursor is JSON null", () => {
    expect(() => decodeCursor("null")).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the cursor object is missing the since field", () => {
    expect(() => decodeCursor(JSON.stringify({ page: 1 }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the cursor object is missing the page field", () => {
    expect(() => decodeCursor(JSON.stringify({ since: "2026-01-01T00:00:00.000Z" }))).toThrow(
      /malformed cursor/,
    );
  });

  it("throws a clear error when since is present but neither a string nor null (e.g. a number)", () => {
    expect(() => decodeCursor(JSON.stringify({ since: 123, page: 1 }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when page is present but not a number (e.g. a string)", () => {
    expect(() => decodeCursor(JSON.stringify({ since: null, page: "1" }))).toThrow(/malformed cursor/);
  });

  it("accepts a cursor whose since is an explicit null with a valid page number", () => {
    expect(decodeCursor(JSON.stringify({ since: null, page: 7 }))).toEqual({ since: null, page: 7 });
  });

  it("accepts a cursor whose since is a non-null ISO string with a valid page number", () => {
    expect(decodeCursor(JSON.stringify({ since: "2026-01-01T00:00:00.000Z", page: 2 }))).toEqual({
      since: "2026-01-01T00:00:00.000Z",
      page: 2,
    });
  });
});

describe("encodeCursor", () => {
  it("encodes as JSON", () => {
    expect(encodeCursor({ since: null, page: 1 })).toBe('{"since":null,"page":1}');
  });
});
