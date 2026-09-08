// Unit coverage for the pure branch classifier (rule-testing.md rule 1) —
// flagged as a gap by plan-audit against docs/plans/plan-code-ast-analysis.md
// Phase 3: previously only exercised indirectly through index-document.test.ts/
// reindex-document.test.ts's broader scenarios, never standalone.

import { describe, expect, it } from "vitest";

import { determineCodeAnalysisBranch } from "./code-analysis-branch.js";
import type { CodeParser } from "@knowhow/code-analysis";

function fakeCodeParser(supports: boolean): CodeParser {
  return {
    supports: () => supports,
    parseFile: () => null,
  };
}

describe("determineCodeAnalysisBranch", () => {
  it("returns null for a non-code document, regardless of other inputs", () => {
    expect(determineCodeAnalysisBranch("markdown", { language: "typescript" }, fakeCodeParser(true), null)).toBeNull();
  });

  it("returns 'ast' when codeAnalysis is a real, non-null result", () => {
    expect(
      determineCodeAnalysisBranch("code", { language: "typescript" }, fakeCodeParser(true), { units: [], imports: [] }),
    ).toBe("ast");
  });

  it("returns 'fallback-unsupported-language' when no codeParser dep is wired", () => {
    expect(determineCodeAnalysisBranch("code", { language: "typescript" }, undefined, null)).toBe(
      "fallback-unsupported-language",
    );
  });

  it("returns 'fallback-unsupported-language' when codeParser.supports() is false", () => {
    expect(determineCodeAnalysisBranch("code", { language: "terraform" }, fakeCodeParser(false), null)).toBe(
      "fallback-unsupported-language",
    );
  });

  it.each([
    ["language", { path: "a.ts", repo: "r", branch: "b" }],
    ["path", { language: "typescript", repo: "r", branch: "b" }],
    ["repo", { language: "typescript", path: "a.ts", branch: "b" }],
    ["branch", { language: "typescript", path: "a.ts", repo: "r" }],
  ])("returns 'fallback-unsupported-language' when metadata is missing %s", (_field, metadata) => {
    expect(determineCodeAnalysisBranch("code", metadata, fakeCodeParser(true), null)).toBe(
      "fallback-unsupported-language",
    );
  });

  it("returns 'fallback-parse-failed' when a parse was actually attempted (metadata complete, language supported) but codeAnalysis is null", () => {
    expect(
      determineCodeAnalysisBranch(
        "code",
        { language: "typescript", path: "a.ts", repo: "r", branch: "b" },
        fakeCodeParser(true),
        null,
      ),
    ).toBe("fallback-parse-failed");
  });
});
