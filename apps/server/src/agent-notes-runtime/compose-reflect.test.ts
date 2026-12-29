// plan-memory-reflect.md Phase 2: reflect's policy (consent, per-member rate, budget) and the limiter, on a fake clock.
import { DEFAULT_MEMORY_COSTING, type MemoryCostingSettings } from "@knowhow/indexing";
import type { BudgetCheckInput, BudgetDecision } from "@knowhow/llm-usage";
import { describe, expect, it, vi } from "vitest";

import { createReflectPolicy, MemberRateLimiter } from "./compose-reflect.js";

const T = "11111111-1111-1111-1111-111111111111";
const ON: MemoryCostingSettings = { ...DEFAULT_MEMORY_COSTING, reflectEnabled: true, reflectSpendLimitMicroUsd: 5_000_000, reflectMemberRatePerMin: 2 };

function setup(settings: MemoryCostingSettings, budget: BudgetDecision = { kind: "ok", spendMicroUsd: 0 }) {
  let now = 0;
  const limiter = new MemberRateLimiter(() => now);
  const checkBeforeCall = vi.fn(async (_input: BudgetCheckInput) => budget);
  const policy = createReflectPolicy({ settings: { resolve: async () => settings }, budgetGuard: { checkBeforeCall }, limiter });
  return { policy, checkBeforeCall, limiter, advance: (ms: number) => { now += ms; } };
}

describe("createReflectPolicy", () => {
  it("denies reflect_disabled by default and touches neither limiter nor budget", async () => {
    const t = setup(DEFAULT_MEMORY_COSTING);
    expect(await t.policy.check(T, "m")).toEqual({ allow: false, reason: "reflect_disabled" });
    expect(t.checkBeforeCall).not.toHaveBeenCalled();
    expect(t.limiter.keyCount).toBe(0);
  });

  it("allows when enabled and in budget, checking the reflect limit on the period", async () => {
    const t = setup(ON);
    expect(await t.policy.check(T, "m")).toEqual({ allow: true });
    expect(t.checkBeforeCall).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T, limitMicroUsd: 5_000_000, period: "monthly", perRunTokenCap: null }));
  });

  it("denies budget_exhausted without reading the ledger when reflect is on but has no money limit", async () => {
    const t = setup({ ...ON, reflectSpendLimitMicroUsd: null });
    expect(await t.policy.check(T, "m")).toEqual({ allow: false, reason: "budget_exhausted" });
    expect(t.checkBeforeCall).not.toHaveBeenCalled();
    expect(t.limiter.keyCount).toBe(0);
  });

  it("denies budget_exhausted on any budget stop (period limit, unpriced with a limit, unreadable ledger)", async () => {
    for (const reason of ["period_limit", "unpriced_limit", "spend_unreadable"] as const) {
      expect(await setup(ON, { kind: "stop", reason }).policy.check(T, "m")).toEqual({ allow: false, reason: "budget_exhausted" });
    }
  });

  it("rate limits per member before the budget is read, so a looping member costs no ledger reads", async () => {
    const t = setup(ON);
    await t.policy.check(T, "m");
    await t.policy.check(T, "m");
    expect(await t.policy.check(T, "m")).toEqual({ allow: false, reason: "rate_limited" });
    expect(t.checkBeforeCall).toHaveBeenCalledTimes(2);
    expect(await t.policy.check(T, "other")).toEqual({ allow: true }); // another member has their own bucket
    expect(await t.policy.check("22222222-2222-2222-2222-222222222222", "m")).toEqual({ allow: true }); // and another tenant's same id
  });
});

describe("rate token refund (2026-12-29 review)", () => {
  it("refunds the token when the budget denies, so repeated budget denials never turn into rate_limited", async () => {
    const t = setup(ON, { kind: "stop", reason: "period_limit" });
    for (let i = 0; i < 5; i++) expect(await t.policy.check(T, "m")).toEqual({ allow: false, reason: "budget_exhausted" });
  });

  it("refunds the token when the budget read throws, then rethrows", async () => {
    const t = setup(ON);
    t.checkBeforeCall.mockRejectedValueOnce(new Error("db down"));
    await expect(t.policy.check(T, "m")).rejects.toThrow("db down");
    expect(await t.policy.check(T, "m")).toEqual({ allow: true });
    expect(await t.policy.check(T, "m")).toEqual({ allow: true });
    expect(await t.policy.check(T, "m")).toEqual({ allow: false, reason: "rate_limited" });
  });

  it("an allowed call keeps its token", async () => {
    const t = setup({ ...ON, reflectMemberRatePerMin: 1 });
    await t.policy.check(T, "m");
    expect(await t.policy.check(T, "m")).toEqual({ allow: false, reason: "rate_limited" });
  });
});

describe("MemberRateLimiter", () => {
  it("frees the minute window after a minute", () => {
    let now = 0;
    const l = new MemberRateLimiter(() => now);
    expect([l.tryConsume("k", 1), l.tryConsume("k", 1)]).toEqual([true, false]);
    now = 60_000;
    expect(l.tryConsume("k", 1)).toBe(true);
  });

  it("caps the hour at ten times the per-minute rate", () => {
    let now = 0;
    const l = new MemberRateLimiter(() => now);
    let allowed = 0;
    for (let i = 0; i < 40; i++) { now = i * 61_000; if (l.tryConsume("k", 1)) allowed++; } // one call per 61 s for ~40 minutes
    expect(allowed).toBe(10);
  });

  it("sweeps idle keys", () => {
    let now = 0;
    const l = new MemberRateLimiter(() => now);
    l.tryConsume("a", 1);
    now = 2 * 3_600_000;
    l.tryConsume("b", 1);
    expect(l.keyCount).toBe(1);
  });
});
