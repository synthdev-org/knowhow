import { describe, expect, it } from "vitest";

import { resolveEffectivePolicy, sourcePolicyDefault } from "./container-indexing-policy.js";

const ON = { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true };

describe("resolveEffectivePolicy", () => {
  it("falls through to the source default when every other layer is absent", () => {
    const result = resolveEffectivePolicy({ sourceDefault: ON });
    expect(result).toMatchObject({ llmEnrichment: true, layer2Enabled: true, layer4Enabled: true });
    expect(result.resolvedFrom).toEqual({ llmEnrichment: "source-default", layer2Enabled: "source-default", layer4Enabled: "source-default" });
  });

  it("applies the order container > project > tenant > source default per field", () => {
    const result = resolveEffectivePolicy({
      container: { layer4Enabled: false },
      project: { layer4Enabled: true, layer2Enabled: false },
      tenant: { layer2Enabled: true, llmEnrichment: true },
      sourceDefault: ON,
    });
    expect(result.resolvedFrom).toEqual({ llmEnrichment: "tenant", layer2Enabled: "project", layer4Enabled: "container" });
    expect(result.layer2Enabled).toBe(false);
    expect(result.layer4Enabled).toBe(false);
  });

  it("lets a container turn LLM off when the tenant default is on", () => {
    expect(resolveEffectivePolicy({ container: { llmEnrichment: false }, tenant: { llmEnrichment: true }, sourceDefault: ON }).llmEnrichment).toBe(false);
  });

  it("lets a container turn LLM on when the tenant default is off (A2, both directions)", () => {
    const result = resolveEffectivePolicy({ container: { llmEnrichment: true }, tenant: { llmEnrichment: false }, sourceDefault: ON });
    expect(result.llmEnrichment).toBe(true);
    expect(result.resolvedFrom.llmEnrichment).toBe("container");
  });

  it("uses the tenant default when the container row leaves llmEnrichment undefined", () => {
    expect(resolveEffectivePolicy({ container: { layer2Enabled: false }, tenant: { llmEnrichment: false }, sourceDefault: ON }).llmEnrichment).toBe(false);
  });

  it("forces layers 2 and 4 off when the master switch is off, even if explicitly enabled", () => {
    const result = resolveEffectivePolicy({ container: { llmEnrichment: false, layer2Enabled: true, layer4Enabled: true }, sourceDefault: ON });
    expect(result).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
  });

  it("keeps the raw layer 4 setting (for the zero-LLM AST path) when the master switch is off", () => {
    const off = resolveEffectivePolicy({ container: { llmEnrichment: false }, sourceDefault: ON });
    expect(off.layer4Requested).toBe(true);
    const offAndDisabled = resolveEffectivePolicy({ container: { llmEnrichment: false, layer4Enabled: false }, sourceDefault: ON });
    expect(offAndDisabled.layer4Requested).toBe(false);
  });

  it("does not force layers on when the master switch is on but the layer default is off", () => {
    const result = resolveEffectivePolicy({ sourceDefault: sourcePolicyDefault("code") });
    expect(result).toMatchObject({ llmEnrichment: true, layer2Enabled: false, layer4Enabled: false });
  });

  it("ignores an absent project layer (undefined) without error", () => {
    expect(resolveEffectivePolicy({ project: undefined, tenant: { llmEnrichment: false }, sourceDefault: ON }).llmEnrichment).toBe(false);
  });
});

describe("sourcePolicyDefault", () => {
  it("reuses defaultEnrichmentLayerConfig and defaults llmEnrichment to true", () => {
    expect(sourcePolicyDefault("code", "typescript")).toEqual({ llmEnrichment: true, layer2Enabled: false, layer4Enabled: true });
    expect(sourcePolicyDefault("confluence")).toEqual({ llmEnrichment: true, layer2Enabled: true, layer4Enabled: true });
  });
});
