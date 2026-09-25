// Structural consistency guard (docs/plans/plan-extend-graph.md Phase 4, Decision 13 in
// spec-code-ast-analysis.md's Decision log): the "which languages get AST coverage" fact is
// declared in two places today, and nothing before this test caught them silently drifting apart:
//
//   - `AST_COVERED_LANGUAGES` (./enrichment-layer-defaults.js) — this module's own domain-owned
//     default table, the single source of truth `index-document.ts`'s/`reindex-document.ts`'s
//     `codeParser.supports` guard and `defaultEnrichmentLayerConfig`'s `layer4Enabled` default both
//     key off.
//   - `SUPPORTED_LANGUAGE_FAMILIES` (`@knowhow/code-analysis`) — the parser adapter's own
//     compile-time list of grammar families `TreeSitterCodeParser` can actually load
//     (`normalizeLanguage`/`resolveGrammarSet`'s exhaustiveness-checked switch both key off it).
//
// `packages/indexing` already has a `package.json` dependency edge on `@knowhow/code-analysis`
// (it consumes `CodeParser`/`CrossFileResolver` for chunking and Layer 4), making it the one
// package positioned to assert both sources of truth agree, without either module reaching into
// the other's internals (architecture rule 14 — only `SUPPORTED_LANGUAGE_FAMILIES`'s public barrel
// export is used here, not a deep import).
//
// The one deliberate divergence between the two lists: `SUPPORTED_LANGUAGE_FAMILIES` lists a
// single `"typescript"` family, because TypeScript's tree-sitter grammar parses plain JavaScript
// too (see `tree-sitter-code-parser.ts`'s `normalizeLanguage` header comment) — there is no
// separate `"javascript"` grammar family to load. `AST_COVERED_LANGUAGES`, by contrast, lists
// `"typescript"` and `"javascript"` as two distinct caller-facing language strings, because
// `map-file.ts`'s language detection (and this default table) key off the caller-facing string,
// not the internal grammar family. This test normalizes `SUPPORTED_LANGUAGE_FAMILIES` onto the
// caller-facing surface (expanding `"typescript"` into `"typescript"` + `"javascript"`) before
// comparing, so that expected, documented merge doesn't produce a false failure — while a REAL
// omission on either side (a language added to one list but not the other) still fails it.
//
// If this test starts failing, that is exactly the drift it exists to catch — see
// spec-code-ast-analysis.md's "Adding a Tier 2 language" checklist for the full list of places a
// new language must be wired in, including the one-line `AST_COVERED_LANGUAGES` addition this test
// guards.

import { SUPPORTED_LANGUAGE_FAMILIES } from "@knowhow/code-analysis";
import { describe, expect, it } from "vitest";

import { AST_COVERED_LANGUAGES } from "./enrichment-layer-defaults.js";

describe("AST-coverage language sets stay in sync across packages", () => {
  it("code-analysis's SUPPORTED_LANGUAGE_FAMILIES and indexing's AST_COVERED_LANGUAGES normalize to the same coverage set", () => {
    const familiesNormalizedToCallerFacingLanguages = new Set<string>();
    for (const family of SUPPORTED_LANGUAGE_FAMILIES) {
      familiesNormalizedToCallerFacingLanguages.add(family);
      // Documented merge: the "typescript" grammar family covers both languages.
      if (family === "typescript") {
        familiesNormalizedToCallerFacingLanguages.add("javascript");
      }
    }

    expect(new Set(AST_COVERED_LANGUAGES)).toEqual(familiesNormalizedToCallerFacingLanguages);
  });
});
