import { describe, expect, it } from "vitest";

import { DAILY_TOKEN_CAP, DEFAULT_TOKEN_BUDGET, describeConventionsConfig, loadConventionsConfig } from "./conventions.config.js";

describe("loadConventionsConfig", () => {
  it("defaults everything off: no generation, no LLM, no tenant", () => {
    expect(loadConventionsConfig({})).toEqual({ enabled: false, llmEnabled: false, tenantIds: [], tokenBudget: DEFAULT_TOKEN_BUDGET, dailyTokenCap: DAILY_TOKEN_CAP });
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
    expect(d).toEqual({ enabled: true, llm: "not-implemented", allowlistedTenants: 1 });
    expect(JSON.stringify(d)).not.toContain("secret-tenant");
  });
});
