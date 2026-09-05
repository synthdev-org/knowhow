import { describe, expect, it } from "vitest";

import { isValidGlobPattern, shouldSkipPath } from "./path-filter.js";

describe("shouldSkipPath", () => {
  it("never skips when both include and exclude are omitted", () => {
    expect(shouldSkipPath("vendor/lib.js")).toBe(false);
    expect(shouldSkipPath("src/index.ts")).toBe(false);
  });

  it("never skips when both include and exclude are empty arrays", () => {
    expect(shouldSkipPath("vendor/lib.js", [], [])).toBe(false);
  });

  describe("include-only", () => {
    it("keeps a path matching an include pattern", () => {
      expect(shouldSkipPath("src/index.ts", ["src/**"])).toBe(false);
    });

    it("skips a path matching none of the include patterns", () => {
      expect(shouldSkipPath("vendor/lib.js", ["src/**"])).toBe(true);
    });

    it("keeps a path matching at least one of several include patterns", () => {
      expect(shouldSkipPath("docs/readme.md", ["src/**", "docs/**"])).toBe(false);
    });
  });

  describe("exclude-only", () => {
    it("skips a path matching an exclude pattern", () => {
      expect(shouldSkipPath("vendor/lib.js", undefined, ["vendor/**"])).toBe(true);
    });

    it("keeps a path matching none of the exclude patterns", () => {
      expect(shouldSkipPath("src/index.ts", undefined, ["vendor/**"])).toBe(false);
    });
  });

  describe("include and exclude together", () => {
    it("exclude wins over a path that also matches include", () => {
      expect(shouldSkipPath("src/generated/foo.ts", ["src/**"], ["src/generated/**"])).toBe(true);
    });

    it("keeps a path that matches include and matches no exclude pattern", () => {
      expect(shouldSkipPath("src/index.ts", ["src/**"], ["src/generated/**"])).toBe(false);
    });

    it("skips a path that matches neither include nor exclude (fails the include gate)", () => {
      expect(shouldSkipPath("vendor/lib.js", ["src/**"], ["src/generated/**"])).toBe(true);
    });
  });
});

describe("isValidGlobPattern", () => {
  it("accepts common glob patterns", () => {
    expect(isValidGlobPattern("vendor/**")).toBe(true);
    expect(isValidGlobPattern("src/**/*.ts")).toBe(true);
    expect(isValidGlobPattern("*.md")).toBe(true);
  });

  it("rejects a pattern with an unclosed bracket", () => {
    expect(isValidGlobPattern("src/[a-z.ts")).toBe(false);
  });

  it("rejects a pattern with an unclosed brace", () => {
    expect(isValidGlobPattern("src/**/*.{ts")).toBe(false);
  });

  it("rejects a pattern with an unclosed extglob paren", () => {
    expect(isValidGlobPattern("src/!(foo")).toBe(false);
  });
});
