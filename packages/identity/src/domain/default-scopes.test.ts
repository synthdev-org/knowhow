import { describe, expect, it } from "vitest";

import { InvalidDefaultScopesError, MAX_DEFAULT_SCOPES, MAX_DEFAULT_SCOPE_LENGTH, normalizeDefaultScopes } from "./default-scopes.js";

describe("normalizeDefaultScopes", () => {
  it("trims entries and accepts the boundary sizes", () => {
    expect(normalizeDefaultScopes([" project:a "])).toEqual(["project:a"]);
    expect(normalizeDefaultScopes(Array.from({ length: MAX_DEFAULT_SCOPES }, (_, i) => `project:${i}`))).toHaveLength(MAX_DEFAULT_SCOPES);
    expect(normalizeDefaultScopes(["x".repeat(MAX_DEFAULT_SCOPE_LENGTH)])).toHaveLength(1);
  });

  it.each([
    ["empty list", []],
    ["too many", Array.from({ length: MAX_DEFAULT_SCOPES + 1 }, (_, i) => `p${i}`)],
    ["too long", ["x".repeat(MAX_DEFAULT_SCOPE_LENGTH + 1)]],
    ["blank", ["  "]],
    ["control character", ["a\nb"]],
    ["non-string", [1]],
    ["not an array", "project:a"],
  ])("rejects %s", (_name, input) => {
    expect(() => normalizeDefaultScopes(input)).toThrow(InvalidDefaultScopesError);
  });

  it("accepts note: and other tags verbatim (shape is not interpreted here), keeps order and duplicates", () => {
    expect(normalizeDefaultScopes(["note:_", "global", "project:a", "project:a"])).toEqual(["note:_", "global", "project:a", "project:a"]);
  });

  it("rejects DEL and tab control characters, and accepts exactly 20 x 100", () => {
    expect(() => normalizeDefaultScopes(["a\u007fb"])).toThrow(InvalidDefaultScopesError);
    expect(() => normalizeDefaultScopes(["a\tb"])).toThrow(InvalidDefaultScopesError);
    expect(normalizeDefaultScopes(Array.from({ length: 20 }, () => "x".repeat(100)))).toHaveLength(20);
  });

  it("measures the 100-character cap after trimming", () => {
    expect(normalizeDefaultScopes([` ${"x".repeat(100)} `])).toEqual(["x".repeat(100)]);
  });

  it.each([[undefined], [null], [{}], [[undefined]], [[null]]])("rejects %j", (input) => {
    expect(() => normalizeDefaultScopes(input)).toThrow(InvalidDefaultScopesError);
  });
});
