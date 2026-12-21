import { describe, expect, it } from "vitest";

import { DEFAULT_RULES_MAX as MODULE_DEFAULT, MAX_RULES_CEILING as MODULE_CEILING, RULE_CLASSES } from "@knowhow/conventions";
import { DEFAULT_RULES_MAX, MAX_RULES_CEILING, RULE_CLASS_IDS, DAILY_TOKEN_CAP, DEFAULT_TOKEN_BUDGET, describeConventionsConfig, loadConventionsConfig, parseDisabledItems } from "./conventions.config.js";

describe("loadConventionsConfig", () => {
  it("defaults everything off: no generation, no LLM, no tenant", () => {
    expect(loadConventionsConfig({})).toEqual({ enabled: false, llmEnabled: false, tenantIds: [], tokenBudget: DEFAULT_TOKEN_BUDGET, dailyTokenCap: DAILY_TOKEN_CAP, disabledItems: [], patternsEnabled: false, rulesEnabled: false, rulesMax: 30, rulesDisabledClasses: [] });
  });

  it.each(["TRUE", "1", "yes", "true ", ""])("%j does not enable either flag (only the literal \"true\" does)", (v) => {
    const c = loadConventionsConfig({ CONVENTIONS_ENABLED: v, CONVENTIONS_LLM_ENABLED: v });
    expect([c.enabled, c.llmEnabled]).toEqual([false, false]);
  });

  it("enables each flag independently and parses the allowlist and budget", () => {
    const c = loadConventionsConfig({ CONVENTIONS_ENABLED: "true", CONVENTIONS_TENANT_IDS: " a, b ,,", CONVENTIONS_TOKEN_BUDGET: "1000" });
    expect(c).toMatchObject({ enabled: true, llmEnabled: false, tenantIds: ["a", "b"], tokenBudget: 1000 });
    expect(loadConventionsConfig({ CONVENTIONS_LLM_ENABLED: "true" })).toMatchObject({ enabled: false, llmEnabled: true });
  });

  it.each(["0", "-5", "1.5", "abc"])("rejects a bad budget %j at boot", (bad) => {
    expect(() => loadConventionsConfig({ CONVENTIONS_TOKEN_BUDGET: bad })).toThrow("CONVENTIONS_TOKEN_BUDGET");
  });

  it("the startup description carries the effective values but never a tenant id", () => {
    const d = describeConventionsConfig(loadConventionsConfig({ CONVENTIONS_ENABLED: "true", CONVENTIONS_TENANT_IDS: "secret-tenant" }));
    expect(d).toEqual({ enabled: true, llm: "not-implemented", allowlistedTenants: 1, patternsEnabled: false, disabledItems: [], rulesEnabled: false, rulesMax: 30, rulesDisabledClasses: [] });
    expect(JSON.stringify(d)).not.toContain("secret-tenant");
  });
});

describe("CONVENTIONS_DISABLED_ITEMS and CONVENTIONS_PATTERNS_ENABLED", () => {
  it.each<[string, string | undefined, string[]]>([
    ["unset", undefined, []],
    ["empty", "", []],
    ["only whitespace and commas", " , ,, ", []],
    ["exact ids, trimmed, sorted and de-duplicated", " test:file-pattern:.test , env:vars-read-by-one-package,test:file-pattern:.test", ["env:vars-read-by-one-package", "test:file-pattern:.test"]],
    ["a prefix star and a pattern id", "interface:*,pattern:hexagonal", ["interface:*", "pattern:hexagonal"]],
    ["the pattern kill switch", "pattern:*", ["pattern:*"]],
  ])("parses %s", (_n, raw, expected) => {
    expect(parseDisabledItems(raw)).toEqual(expected);
  });

  it.each<[string, string]>([
    ["a lone star (it would disable everything by a typo)", "*"],
    ["a star in the middle", "interface:*:x"],
    ["a star before a later entry's own star", "a*b*"],
    ["an over-long entry", "x".repeat(201)],
    ["too many entries", Array.from({ length: 201 }, (_, i) => `id:${i}`).join(",")],
  ])("rejects %s at boot, because a kill switch that silently does nothing is the worst failure", (_n, raw) => {
    expect(() => loadConventionsConfig({ CONVENTIONS_DISABLED_ITEMS: raw })).toThrow("CONVENTIONS_DISABLED_ITEMS");
  });

  it.each(["TRUE", "1", "yes", "true ", ""])("%j does not enable patterns (only the literal \"true\" does)", (v) => {
    expect(loadConventionsConfig({ CONVENTIONS_PATTERNS_ENABLED: v }).patternsEnabled).toBe(false);
    expect(loadConventionsConfig({ CONVENTIONS_PATTERNS_ENABLED: "true" }).patternsEnabled).toBe(true);
  });

  it("the startup description lists the effective switches", () => {
    const d = describeConventionsConfig(loadConventionsConfig({ CONVENTIONS_DISABLED_ITEMS: "env:*", CONVENTIONS_PATTERNS_ENABLED: "true" }));
    expect(d).toMatchObject({ patternsEnabled: true, disabledItems: ["env:*"] });
  });
});

describe("CONVENTIONS_RULES_* (sourced rules)", () => {
  it.each(["TRUE", "1", "yes", "true ", ""])("%j does not enable rules (only the literal \"true\" does)", (v) => {
    expect(loadConventionsConfig({ CONVENTIONS_ENABLED: "true", CONVENTIONS_RULES_ENABLED: v }).rulesEnabled).toBe(false);
  });
  it("rules need CONVENTIONS_ENABLED as well", () => {
    expect(loadConventionsConfig({ CONVENTIONS_RULES_ENABLED: "true" }).rulesEnabled).toBe(false);
    expect(loadConventionsConfig({ CONVENTIONS_ENABLED: "true", CONVENTIONS_RULES_ENABLED: "true" }).rulesEnabled).toBe(true);
  });
  it.each<[string | undefined, number]>([[undefined, 30], ["", 30], ["1", 1], ["50", 50], [" 12 ", 12]])("CONVENTIONS_RULES_MAX %j is %i", (raw, want) => {
    expect(loadConventionsConfig({ CONVENTIONS_RULES_MAX: raw }).rulesMax).toBe(want);
  });
  it.each(["0", "51", "-1", "1.5", "abc"])("rejects CONVENTIONS_RULES_MAX %j at boot", (bad) => {
    expect(() => loadConventionsConfig({ CONVENTIONS_RULES_MAX: bad })).toThrow("CONVENTIONS_RULES_MAX");
  });
  it("parses the disabled classes sorted and de-duplicated, and an unknown class fails boot (a silent kill switch is the worst failure)", () => {
    expect(loadConventionsConfig({ CONVENTIONS_RULES_DISABLED_CLASSES: " scripts, adr ,scripts,," }).rulesDisabledClasses).toEqual(["adr", "scripts"]);
    expect(() => loadConventionsConfig({ CONVENTIONS_RULES_DISABLED_CLASSES: "adr,agentdoc" })).toThrow("CONVENTIONS_RULES_DISABLED_CLASSES");
  });
});

describe("config constants stay equal to the module's (drift guard)", () => {
  it("class ids and the count caps", () => {
    expect([...RULE_CLASS_IDS].sort()).toEqual(RULE_CLASSES.map((c) => c.id).sort());
    expect([DEFAULT_RULES_MAX, MAX_RULES_CEILING]).toEqual([MODULE_DEFAULT, MODULE_CEILING]);
  });
});
