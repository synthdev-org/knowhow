// Composition of reflect's policy (plan-memory-reflect.md Phase 2): consent (the tenant's `reflectEnabled`), a per-member
// rate limit and the tenant budget. Consent first (a disabled tenant touches neither limiter nor ledger), then rate, then budget.
// Search never imports indexing or llm-usage; this is the bridge. No env flag (owner decision 2026-12-29).
import type { MemoryCostingResolver } from "@knowhow/indexing";
import type { BudgetDecision, BudgetGuard } from "@knowhow/llm-usage";
import type { ReflectDecision, ReflectPolicyPort } from "@knowhow/search";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const HOURLY_FACTOR = 10; // hourly cap = 10x the per-minute rate (plan D9: 6/min, 60/hour)
const SWEEP_EVERY_MS = 5 * MINUTE_MS;

/**
 * Sliding-window per-key limiter: at most `perMinute` calls in the last minute and `perMinute * 10` in the last hour. In
 * memory, per process (a restart or a second replica resets it; the tenant budget is the durable backstop). The clock is injected.
 */
export class MemberRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private lastSweep: number;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.lastSweep = now();
  }

  get keyCount(): number {
    return this.hits.size;
  }

  tryConsume(key: string, perMinute: number): boolean {
    const t = this.now();
    this.sweep(t);
    const recent = (this.hits.get(key) ?? []).filter((at) => t - at < HOUR_MS);
    const lastMinute = recent.filter((at) => t - at < MINUTE_MS).length;
    if (lastMinute >= perMinute || recent.length >= perMinute * HOURLY_FACTOR) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    return true;
  }

  /** Gives back the most recent consumption (a call the budget then refused must not burn the member's rate window). */
  refund(key: string): void {
    this.hits.get(key)?.pop();
  }

  private sweep(t: number): void {
    if (t - this.lastSweep < SWEEP_EVERY_MS) return;
    this.lastSweep = t;
    for (const [key, at] of this.hits) if (at.every((x) => t - x >= HOUR_MS)) this.hits.delete(key);
  }
}

export interface ReflectPolicyDeps {
  settings: Pick<MemoryCostingResolver, "resolve">;
  budgetGuard: Pick<BudgetGuard, "checkBeforeCall">;
  limiter: Pick<MemberRateLimiter, "tryConsume" | "refund">;
}

export function createReflectPolicy(deps: ReflectPolicyDeps): ReflectPolicyPort {
  return {
    async check(tenantId: string, memberId: string): Promise<ReflectDecision> {
      const s = await deps.settings.resolve(tenantId); // fails open to the defaults (reflect off), so a read error denies
      if (!s.reflectEnabled) return { allow: false, reason: "reflect_disabled" };
      // Enabling requires a money limit (RF-D5); a row that is on without one (written past the admin use case) must not run unbounded.
      if (s.reflectSpendLimitMicroUsd === null) return { allow: false, reason: "budget_exhausted" };
      const key = `${tenantId}|${memberId}`;
      if (!deps.limiter.tryConsume(key, s.reflectMemberRatePerMin)) return { allow: false, reason: "rate_limited" };
      let d: BudgetDecision;
      try {
        d = await deps.budgetGuard.checkBeforeCall({ tenantId, limitMicroUsd: s.reflectSpendLimitMicroUsd, period: s.period, perRunTokenCap: null, runTokensSoFar: 0, alertPct: s.alertPct });
      } catch (error) {
        deps.limiter.refund(key);
        throw error;
      }
      if (d.kind === "ok") return { allow: true };
      deps.limiter.refund(key); // a budget denial costs nothing, so it must not spend the rate token
      return { allow: false, reason: "budget_exhausted" };
    },
  };
}
