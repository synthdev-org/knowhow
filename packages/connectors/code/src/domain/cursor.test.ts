import { describe, expect, it } from "vitest";

import { decodeCursor, encodeCursor, type CodeCursor } from "./cursor.js";

describe("code connector cursor codec", () => {
  it("decodes a null cursor as the initial from-scratch state", () => {
    expect(decodeCursor(null)).toEqual({ sinceSha: null, targetSha: null, offset: 0 });
  });

  it("round-trips a fully populated mid-run cursor", () => {
    const cursor: CodeCursor = { sinceSha: "abc123", targetSha: "def456", offset: 7 };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("round-trips a terminal cursor (targetSha null, offset reset)", () => {
    const cursor: CodeCursor = { sinceSha: "abc123", targetSha: null, offset: 0 };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("throws on an unparseable cursor", () => {
    expect(() => decodeCursor("not-json")).toThrow(/unparseable cursor/);
  });

  it("throws on a malformed (wrong-shaped) cursor", () => {
    expect(() => decodeCursor(JSON.stringify({ foo: "bar" }))).toThrow(/malformed cursor/);
  });

  it("throws malformed cursor when the parsed JSON is not an object (e.g. a bare number)", () => {
    expect(() => decodeCursor(JSON.stringify(42))).toThrow(/malformed cursor/);
  });

  it("throws malformed cursor when the parsed JSON is null", () => {
    expect(() => decodeCursor("null")).toThrow(/malformed cursor/);
  });

  it("throws malformed cursor when sinceSha is present but not a string or null", () => {
    expect(() =>
      decodeCursor(JSON.stringify({ sinceSha: 123, targetSha: "abc", offset: 0 })),
    ).toThrow(/malformed cursor/);
  });

  it("throws malformed cursor when targetSha is present but not a string or null", () => {
    expect(() =>
      decodeCursor(JSON.stringify({ sinceSha: "abc", targetSha: 123, offset: 0 })),
    ).toThrow(/malformed cursor/);
  });

  it("throws malformed cursor when offset is present but not a number", () => {
    expect(() =>
      decodeCursor(JSON.stringify({ sinceSha: "abc", targetSha: "def", offset: "7" })),
    ).toThrow(/malformed cursor/);
  });

  it("throws malformed cursor when the sinceSha key is missing entirely", () => {
    expect(() => decodeCursor(JSON.stringify({ targetSha: "abc", offset: 0 }))).toThrow(
      /malformed cursor/,
    );
  });

  it("throws malformed cursor when the targetSha key is missing entirely", () => {
    expect(() => decodeCursor(JSON.stringify({ sinceSha: "abc", offset: 0 }))).toThrow(
      /malformed cursor/,
    );
  });

  it("throws malformed cursor when the offset key is missing entirely", () => {
    expect(() => decodeCursor(JSON.stringify({ sinceSha: "abc", targetSha: "def" }))).toThrow(
      /malformed cursor/,
    );
  });
});
