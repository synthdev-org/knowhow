// Config namespace: CONVENTIONS_* only (architecture rule 13). docs/plans/plan-codebase-conventions.md A7/Phase 0 decision 7.
//
// Both switches are default-OFF (`=== "true"`): a typo must never turn code-to-LLM generation on. `tenantIds` is the rollout
// allowlist (the INDEXING_RAPTOR_TENANT_IDS pattern; empty = no tenant). None of these gate the protective reconcile
// (sensitivity re-check, orphan removal) or `PurgeProfiles`: emptying the allowlist is the rollback and must never stop protection.
// The numeric thresholds (5% trigger, 24 h window, N=3, 10% violation share) are named constants in the module, not env.

export interface ConventionsConfig {
  /** CONVENTIONS_ENABLED === "true": profile generation may run (the CLI and the Phase 4 scheduler). */
  readonly enabled: boolean;
  /** CONVENTIONS_LLM_ENABLED === "true". INERT: no LLM path is implemented (deterministic generation only); kept so the allowlisted env name and a future kill switch need no migration. */
  readonly llmEnabled: boolean;
  /** CONVENTIONS_TENANT_IDS: tenants generation may run for. */
  readonly tenantIds: readonly string[];
  /** CONVENTIONS_TOKEN_BUDGET: per-run estimated-token budget (a global default, a recorded narrowing of M4's "tenant-configured"). */
  readonly tokenBudget: number;
  /** Per-tenant daily token cap: a constant, not env (Phase 0 decision 7). Starting value, tune against measured spend. */
  readonly dailyTokenCap: number;
}

export const DEFAULT_TOKEN_BUDGET = 400_000; // PRD M4
export const DAILY_TOKEN_CAP = 2_000_000; // five default runs per tenant per UTC day (assumption, PRD D10)

function parseTenantIds(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

function parseBudget(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TOKEN_BUDGET;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`CONVENTIONS_TOKEN_BUDGET must be a positive integer (got "${raw}")`);
  return n;
}

export function loadConventionsConfig(env: NodeJS.ProcessEnv = process.env): ConventionsConfig {
  return {
    enabled: env.CONVENTIONS_ENABLED === "true",
    llmEnabled: env.CONVENTIONS_LLM_ENABLED === "true",
    tenantIds: parseTenantIds(env.CONVENTIONS_TENANT_IDS),
    tokenBudget: parseBudget(env.CONVENTIONS_TOKEN_BUDGET),
    dailyTokenCap: DAILY_TOKEN_CAP,
  };
}

/**
 * The one startup line: the effective switches, so an operator can see what a Doppler change actually did (it prints no tenant ids,
 * only their count). Shipped generation is deterministic (no model call), so `llm` is always "not-implemented": CONVENTIONS_LLM_ENABLED,
 * CONVENTIONS_TOKEN_BUDGET and the daily cap are parsed but inert until the deferred selection layer (plan Phase 3) exists, and are
 * deliberately not printed as if they did something.
 */
export function describeConventionsConfig(config: ConventionsConfig): Record<string, unknown> {
  return { enabled: config.enabled, llm: "not-implemented", allowlistedTenants: config.tenantIds.length };
}
