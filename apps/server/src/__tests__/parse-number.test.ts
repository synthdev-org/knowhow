// Unit coverage for the shared optional-numeric env-var parser (docs/rules/
// rule-testing.md rule 1 — new logic, unit test in the same change). The
// behaviors under test: blank-or-unset yields undefined so each module's
// `?? DEFAULT` fallback applies (a bare `Number("")` is 0, which would
// silently produce a wrong-but-valid-looking config value instead), and a
// present but non-numeric value fails fast with an error naming the
// variable.

import { describe, expect, it } from "vitest";

import { parseOptionalNumber, parseOptionalPositiveInteger } from "../config/parse-number.js";

describe("parseOptionalNumber", () => {
  it("returns undefined when the variable is unset, so the caller's default applies", () => {
    expect(parseOptionalNumber("WIKI_RECONCILE_WINDOW", undefined)).toBeUndefined();
  });

  it("returns undefined for an empty string — never a silent 0", () => {
    expect(parseOptionalNumber("WIKI_RECONCILE_WINDOW", "")).toBeUndefined();
  });

  it("returns undefined for a whitespace-only value", () => {
    expect(parseOptionalNumber("WIKI_RECONCILE_WINDOW", "   ")).toBeUndefined();
  });

  it("parses a valid integer string to its number", () => {
    expect(parseOptionalNumber("WIKI_GOLIVE_MIN_STABLE_RUNS", "5")).toBe(5);
  });

  it("parses a valid fractional string to its number", () => {
    expect(parseOptionalNumber("WIKI_RECONCILE_JACCARD_MIN", "0.6")).toBe(0.6);
  });

  it("throws a config error naming the variable for a non-numeric value", () => {
    expect(() => parseOptionalNumber("WIKI_GOLIVE_MIN_STABLE_RUNS", "abc")).toThrow(
      /WIKI_GOLIVE_MIN_STABLE_RUNS.*"abc"/,
    );
  });

  it("throws for Infinity — not a usable config value even though Number('Infinity') is finite-typed as a number", () => {
    expect(() => parseOptionalNumber("WIKI_RATE_LIMIT_CAPACITY", "Infinity")).toThrow(/WIKI_RATE_LIMIT_CAPACITY/);
  });
});

describe("parseOptionalPositiveInteger", () => {
  it("returns undefined when the variable is unset, so the caller's default applies", () => {
    expect(parseOptionalPositiveInteger("RERANKING_MAX_CONCURRENT", undefined)).toBeUndefined();
  });

  it("returns undefined for an empty string", () => {
    expect(parseOptionalPositiveInteger("RERANKING_MAX_CONCURRENT", "")).toBeUndefined();
  });

  it("parses a valid positive integer string to its number", () => {
    expect(parseOptionalPositiveInteger("RERANKING_MAX_CONCURRENT", "8")).toBe(8);
  });

  it("throws a config error naming the variable for a non-numeric value", () => {
    expect(() => parseOptionalPositiveInteger("RERANKING_MAX_CONCURRENT", "abc")).toThrow(
      /RERANKING_MAX_CONCURRENT.*"abc"/,
    );
  });

  it("throws for 0 — never a valid 'unlimited' or 'off' convention for this family", () => {
    expect(() => parseOptionalPositiveInteger("RERANKING_MAX_CONCURRENT", "0")).toThrow(
      /RERANKING_MAX_CONCURRENT must be a positive integer, got "0"/,
    );
  });

  it("throws for a negative value", () => {
    expect(() => parseOptionalPositiveInteger("SEARCH_RERANK_TOP_N", "-1")).toThrow(/SEARCH_RERANK_TOP_N/);
  });

  it("throws for a non-integer numeric value", () => {
    expect(() => parseOptionalPositiveInteger("SEARCH_RERANK_TOP_N", "3.5")).toThrow(/SEARCH_RERANK_TOP_N/);
  });
});
