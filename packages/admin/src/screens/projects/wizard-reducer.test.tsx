import { describe, expect, it } from "vitest";

import { buildCreateRequest, describeDataEgress, initialWizardState, stepForField, validateStep, wizardReducer, type WizardState } from "./wizard-reducer";

const at = (over: Partial<WizardState>): WizardState => ({ ...initialWizardState, ...over });

describe("wizardReducer", () => {
  it("blocks leaving step 1 without a name and records the field error", () => {
    const s = wizardReducer(initialWizardState, { type: "next" });
    expect(s.step).toBe(1);
    expect(s.errors.name).toBeTruthy();
  });
  it("advances and clears errors when the step is valid", () => {
    const s = wizardReducer(at({ name: "Acme", errors: { name: "x" } }), { type: "next" });
    expect(s.step).toBe(2);
    expect(s.errors).toEqual({});
  });
  it("requires a source type on step 2 and a folder on step 3", () => {
    expect(validateStep(at({ step: 2 }))).toHaveProperty("sourceType");
    expect(validateStep(at({ step: 3, path: "  " }))).toHaveProperty("path");
    expect(validateStep(at({ step: 3, path: "/r/a" }))).toEqual({});
  });
  it("forces an explicit LLM choice on step 4 (D9)", () => {
    expect(validateStep(at({ step: 4, llm: null }))).toHaveProperty("llm");
    expect(validateStep(at({ step: 4, llm: false }))).toEqual({});
  });
  it("editing a field clears only that field's error", () => {
    const s = wizardReducer(at({ errors: { name: "a", path: "b" } }), { type: "set", field: "name", value: "x" });
    expect(s.errors).toEqual({ path: "b" });
  });
  it("back never goes below step 1; next never above 5", () => {
    expect(wizardReducer(initialWizardState, { type: "back" }).step).toBe(1);
    expect(wizardReducer(at({ step: 5 }), { type: "next" }).step).toBe(5);
  });
  it("a server field error jumps to the step that owns the field", () => {
    const s = wizardReducer(at({ step: 5 }), { type: "serverError", field: "path", message: "bad" });
    expect(s.step).toBe(3);
    expect(s.errors.path).toBe("bad");
    expect(stepForField("name")).toBe(1);
    expect(stepForField("llmEnrichment")).toBe(4);
    expect(stepForField("unknown")).toBe(5);
  });
});

describe("buildCreateRequest", () => {
  it("sends llmEnrichment:false with no layer flags when LLM is off", () => {
    const body = buildCreateRequest(at({ name: " P ", path: " /r/a ", llm: false, scopes: "a, b", include: "src/**\nlib/**" }));
    expect(body.policy).toEqual({ llmEnrichment: false });
    expect(body.name).toBe("P");
    expect(body.sources[0]).toMatchObject({ source: "code", config: { path: "/r/a", include: ["src/**", "lib/**"] }, scopes: ["a", "b"] });
    expect(body.sources[0].config).not.toHaveProperty("branch");
  });
  it("carries the layer toggles when LLM is on", () => {
    expect(buildCreateRequest(at({ name: "P", path: "/r", llm: true, layer4: false })).policy).toEqual({ llmEnrichment: true, layer2Enabled: true, layer4Enabled: false });
  });
});

describe("describeDataEgress", () => {
  it("is unambiguous in both directions", () => {
    expect(describeDataEgress(false, true, true)).toMatch(/^Nothing is sent to an LLM/);
    expect(describeDataEgress(true, true, false)).toMatch(/sent to your configured LLM provider.*propositions/);
    expect(describeDataEgress(null, true, true)).toBe("Not chosen yet.");
  });
});

describe("GitHub origin (Phases 7B/7D)", () => {
  const gh = (over: Partial<WizardState>) => at({ step: 3, origin: "github", ...over });

  it("needs an owner/name repository and, per auth, a connection or a token", () => {
    expect(validateStep(gh({ githubRepo: "nope" })).repo).toBeTruthy();
    expect(validateStep(gh({ githubRepo: "acme/widgets", githubAuth: "app", connectionId: "" })).connection).toBeTruthy();
    expect(validateStep(gh({ githubRepo: "acme/widgets", githubAuth: "pat", patToken: " " })).token).toBeTruthy();
    expect(validateStep(gh({ githubRepo: "acme/widgets", githubAuth: "app", connectionId: "c1" }))).toEqual({});
    expect(validateStep(gh({ githubRepo: "acme/widgets", githubAuth: "pat", patToken: "github_pat_x" }))).toEqual({});
  });

  it("sends an App source with its connection and no token, a token source with the token and no connection", () => {
    const app = buildCreateRequest(gh({ name: "P", githubRepo: "acme/widgets", githubAuth: "app", connectionId: "c1", patToken: "leftover", branch: "main" }));
    expect(app.sources[0]!.config).toEqual({ origin: "github", auth: "app", owner: "acme", repo: "widgets", connectionId: "c1", branch: "main" });
    const pat = buildCreateRequest(gh({ name: "P", githubRepo: "acme/widgets", githubAuth: "pat", patToken: " github_pat_x ", connectionId: "stale" }));
    expect(pat.sources[0]!.config).toEqual({ origin: "github", auth: "pat", owner: "acme", repo: "widgets", token: "github_pat_x" });
  });

  it("routes a rejected token or connection back to step 3", () => {
    expect(stepForField("token")).toBe(3);
    expect(stepForField("connection")).toBe(3);
  });
});
