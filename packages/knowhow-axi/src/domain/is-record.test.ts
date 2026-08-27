import { describe, expect, it } from "vitest";

import { isRecord } from "./is-record.js";

describe("isRecord", () => {
  it("returns true for a plain object", () => {
    expect(isRecord({ a: 1 })).toBe(true);
  });

  it("returns false for null", () => {
    expect(isRecord(null)).toBe(false);
  });

  it("returns false for an array", () => {
    expect(isRecord([1, 2])).toBe(false);
  });

  it("returns false for primitives and undefined", () => {
    expect(isRecord("x")).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});
