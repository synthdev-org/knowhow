import { describe, expect, it } from "vitest";
import { EXIT_CODES, exitCodeFor, mapToolError, type ExitCodeKind, type ToolErrorKind } from "./exit-codes.js";

describe("exitCodeFor", () => {
  const table: Array<[ExitCodeKind, number]> = [
    ["SUCCESS", 0],
    ["NOT_FOUND", 1],
    ["AMBIGUOUS_REFERENCE", 2],
    ["INVALID_ARGUMENT", 3],
    ["TRANSPORT_FAILURE", 10],
    ["AUTH_FAILURE", 11],
    ["LICENSE_INVALID", 12],
    ["USAGE_ERROR", 64],
    ["INTERNAL_ERROR", 70],
    ["UNEXPECTED_RESPONSE_SHAPE", 71],
  ];

  it.each(table)("maps %s to exit code %i", (kind, code) => {
    expect(exitCodeFor(kind)).toBe(code);
  });

  it("has no table entry outside the documented set", () => {
    expect(Object.keys(EXIT_CODES).sort()).toEqual(table.map(([kind]) => kind).sort());
  });

  it("assigns every kind a distinct exit code", () => {
    const codes = Object.values(EXIT_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe("mapToolError", () => {
  const table: Array<[ToolErrorKind, number]> = [
    ["NOT_FOUND", 1],
    ["AMBIGUOUS_REFERENCE", 2],
    ["INVALID_ARGUMENT", 3],
  ];

  it.each(table)("maps mcp-server/ error_code %s to exit code %i", (errorCode, code) => {
    expect(mapToolError(errorCode)).toBe(code);
  });

  it("agrees with exitCodeFor for every tool-error kind (no separate table to drift)", () => {
    for (const [errorCode, code] of table) {
      expect(mapToolError(errorCode)).toBe(exitCodeFor(errorCode));
    }
  });
});
