// Unit coverage for defaultEnrichmentLayerConfig (rule-testing rule 1).
// Every declared source value plus an unrecognized one, proving the
// `code`-only branch (plan-improve-code-indexing.md Phase 2's own acceptance
// criterion: "defaultEnrichmentLayerConfig('code')` returns
// `{ layer2Enabled: false, layer4Enabled: false }` and every other input
// returns both `true`").

import { describe, expect, it } from "vitest";

import { defaultEnrichmentLayerConfig } from "./enrichment-layer-defaults.js";

describe("defaultEnrichmentLayerConfig", () => {
  it("returns both layers disabled for source = 'code'", () => {
    expect(defaultEnrichmentLayerConfig("code")).toEqual({
      layer2Enabled: false,
      layer4Enabled: false,
    });
  });

  it("returns both layers enabled for source = 'confluence'", () => {
    expect(defaultEnrichmentLayerConfig("confluence")).toEqual({
      layer2Enabled: true,
      layer4Enabled: true,
    });
  });

  it("returns both layers enabled for source = 'slack'", () => {
    expect(defaultEnrichmentLayerConfig("slack")).toEqual({
      layer2Enabled: true,
      layer4Enabled: true,
    });
  });

  it("returns both layers enabled for source = 'github'", () => {
    expect(defaultEnrichmentLayerConfig("github")).toEqual({
      layer2Enabled: true,
      layer4Enabled: true,
    });
  });

  it("returns both layers enabled for source = 'webhook'", () => {
    expect(defaultEnrichmentLayerConfig("webhook")).toEqual({
      layer2Enabled: true,
      layer4Enabled: true,
    });
  });

  it("returns both layers enabled for an unrecognized/unknown source (fail-open, not fail-closed)", () => {
    expect(defaultEnrichmentLayerConfig("some-future-source-type")).toEqual({
      layer2Enabled: true,
      layer4Enabled: true,
    });
  });

  it("returns both layers enabled for an empty-string source", () => {
    expect(defaultEnrichmentLayerConfig("")).toEqual({
      layer2Enabled: true,
      layer4Enabled: true,
    });
  });

  // Widened `language` branch (docs/plans/plan-code-ast-analysis.md Phase 3):
  // for source='code', layer4Enabled now depends on whether `language` is a
  // Tier 1 (AST-covered) language. layer2Enabled stays false for 'code'
  // regardless of language — no AST-derived proposition path exists.
  describe("widened language branch (source='code')", () => {
    it.each(["typescript", "javascript", "php", "go", "python"])(
      "returns layer4Enabled=true for AST-covered Tier 1 language %s",
      (language) => {
        expect(defaultEnrichmentLayerConfig("code", language)).toEqual({
          layer2Enabled: false,
          layer4Enabled: true,
        });
      },
    );

    // docs/plans/plan-code-ast-analysis.md Phase 6 — Tier 2 languages get the identical
    // layer4Enabled flip Tier 1 already gets; only AST_COVERED_LANGUAGES membership matters here,
    // not tier. Kotlin/Swift ship without a prebuilt `.wasm` in their own canonical npm packages
    // (see kotlin.ts's/swift.ts's own header comments for the substitute grammar sources used),
    // but that's an adapter-wiring detail, not a language-support gap — all eight of the PRD's
    // proposed Tier 2 languages are shipped.
    it.each(["ruby", "java", "rust", "c", "cpp", "csharp", "kotlin", "swift"])("returns layer4Enabled=true for AST-covered Tier 2 language %s", (language) => {
      expect(defaultEnrichmentLayerConfig("code", language)).toEqual({
        layer2Enabled: false,
        layer4Enabled: true,
      });
    });

    it("returns layer4Enabled=false for an unrecognized/Tier-3 language (e.g. terraform)", () => {
      expect(defaultEnrichmentLayerConfig("code", "terraform")).toEqual({
        layer2Enabled: false,
        layer4Enabled: false,
      });
    });

    it("returns layer4Enabled=false when language is null", () => {
      expect(defaultEnrichmentLayerConfig("code", null)).toEqual({
        layer2Enabled: false,
        layer4Enabled: false,
      });
    });

    it("returns layer4Enabled=false when language is omitted entirely (backward-compatible 2-arg call)", () => {
      expect(defaultEnrichmentLayerConfig("code")).toEqual({
        layer2Enabled: false,
        layer4Enabled: false,
      });
    });

    it("a non-code source is unaffected by language regardless of value (both layers stay enabled)", () => {
      expect(defaultEnrichmentLayerConfig("confluence", "typescript")).toEqual({
        layer2Enabled: true,
        layer4Enabled: true,
      });
      expect(defaultEnrichmentLayerConfig("confluence", null)).toEqual({
        layer2Enabled: true,
        layer4Enabled: true,
      });
    });
  });
});
