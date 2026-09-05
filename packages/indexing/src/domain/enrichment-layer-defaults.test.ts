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
});
