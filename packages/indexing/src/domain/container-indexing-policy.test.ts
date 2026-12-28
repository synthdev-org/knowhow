import { describe, expect, it } from "vitest";

import { applySourceLlmOverride, LLM_FORBIDDEN_SOURCE_LIST, resolveEffectivePolicy, sourcePolicyDefault } from "./container-indexing-policy.js";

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

describe("resolveEffectivePolicy: narrow-only container override under a project (D15)", () => {
  const base = { sourceDefault: ON, tenant: { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true } };

  // [project llm, container llm, expected llm, expected tier]
  it.each([
    [false, true, false, "project"], // a stale container "on" never beats the project's "off"
    [false, false, false, "container"], // a container "off" is honoured
    [true, false, false, "container"], // narrowing from on to off works
    [true, true, true, "project"], // on under on stays on
    [false, undefined, false, "project"], // no container row: the project decides
    [true, undefined, true, "project"],
  ] as const)("project llm=%s, container llm=%s -> llm=%s from %s", (project, container, expected, tier) => {
    const result = resolveEffectivePolicy({ ...base, project: { llmEnrichment: project }, container: { llmEnrichment: container } });
    expect(result.llmEnrichment).toBe(expected);
    expect(result.resolvedFrom.llmEnrichment).toBe(tier);
  });

  it("applies the same rule per layer: a container layer 'on' cannot re-enable a layer the project turned off", () => {
    const result = resolveEffectivePolicy({
      ...base,
      project: { llmEnrichment: true, layer2Enabled: false },
      container: { layer2Enabled: true, layer4Enabled: false },
    });
    expect(result.layer2Enabled).toBe(false);
    expect(result.layer4Enabled).toBe(false);
  });

  it("a project that inherits (undefined) falls through to the tenant, and a container 'on' still cannot widen past that chain", () => {
    const result = resolveEffectivePolicy({
      sourceDefault: ON,
      tenant: { llmEnrichment: false },
      project: { llmEnrichment: undefined as unknown as boolean },
      container: { llmEnrichment: true },
    });
    expect(result.llmEnrichment).toBe(false);
  });

  it("keeps plain override semantics when no project owns the container (container on beats tenant off)", () => {
    const result = resolveEffectivePolicy({ sourceDefault: ON, tenant: { llmEnrichment: false }, container: { llmEnrichment: true } });
    expect(result.llmEnrichment).toBe(true);
    expect(result.resolvedFrom.llmEnrichment).toBe("container");
  });

  it("never lets an on-layer through when the project master switch is off", () => {
    const result = resolveEffectivePolicy({ ...base, project: { llmEnrichment: false }, container: { layer2Enabled: true, layer4Enabled: true } });
    expect(result).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
  });
});

describe("conventions hard LLM override (plan-codebase-conventions A4)", () => {
  it("defaults every LLM path off for source conventions", () => {
    expect(sourcePolicyDefault("conventions")).toEqual({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
  });

  it("forces LLM off even when container, project and tenant layers all say on", () => {
    const resolved = resolveEffectivePolicy({
      container: { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true },
      tenant: { llmEnrichment: true },
      sourceDefault: ON,
    });
    const forced = applySourceLlmOverride("conventions", resolved);
    expect(forced).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false, layer2Requested: false, layer4Requested: false });
  });

  it("leaves every other source untouched", () => {
    const resolved = resolveEffectivePolicy({ tenant: { llmEnrichment: true }, sourceDefault: ON });
    expect(applySourceLlmOverride("code", resolved)).toBe(resolved);
  });
});

describe("agent-beliefs is LLM-forbidden (spec-shared-memory.md P5-D1)", () => {
  it("is all off by default, forced off, and listed for the stamp SQL", () => {
    expect(sourcePolicyDefault("agent-beliefs")).toEqual({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
    expect(applySourceLlmOverride("agent-beliefs", resolveEffectivePolicy({ tenant: { llmEnrichment: true }, container: { layer2Enabled: true }, sourceDefault: ON }))).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
    expect([...LLM_FORBIDDEN_SOURCE_LIST].sort()).toEqual(["agent-beliefs", "agent-notes", "conventions"]);
  });
});

describe("agent-notes is LLM-forbidden (spec-agent-notes.md D2)", () => {
  it("source default is all off and the hard override beats a tenant-on policy", () => {
    expect(sourcePolicyDefault("agent-notes")).toEqual({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
    const forced = applySourceLlmOverride("agent-notes", resolveEffectivePolicy({ tenant: { llmEnrichment: true }, container: { layer2Enabled: true }, sourceDefault: ON }));
    expect(forced).toMatchObject({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false });
  });

  it("is listed for the stamp-batch SQL", () => {
    expect(LLM_FORBIDDEN_SOURCE_LIST).toContain("agent-notes");
  });
});
