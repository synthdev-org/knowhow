// Config namespace: CONVENTIONS_* only (architecture rule 13). docs/plans/plan-codebase-conventions.md A7/Phase 0 decision 7.
//
// The generation switches are default-OFF (`=== "true"`): a typo must never turn code-to-LLM generation on. `tenantIds` is the rollout
// allowlist (the INDEXING_RAPTOR_TENANT_IDS pattern; empty = no tenant). None of these gate the protective reconcile
// (sensitivity re-check, orphan removal) or `PurgeProfiles`: emptying the allowlist is the rollback and must never stop protection.
// CONVENTIONS_RULES_* (docs/plans/plan-conventions-sourced-rules.md "Flags and configuration"): the sourced-rules harvest. Default OFF, needs CONVENTIONS_ENABLED.
// The numeric thresholds (5% trigger, 24 h window, N=3, 10% violation share) are named constants in the module, not env.

import type { RuleSourceClass } from "@knowhow/conventions";

// Local copies (drift-guarded by conventions.config.test.ts against the module's own): the config stays a plain parse with no runtime import of the module barrel.
export const DEFAULT_RULES_MAX = 30;
export const MAX_RULES_CEILING = 50;
export const RULE_CLASS_IDS: readonly RuleSourceClass[] = ["dep-cruiser", "eslint", "biome", "tsconfig", "ci", "hooks", "scripts", "agent-doc", "contributor-doc", "adr"];

export interface ConventionsConfig {
  /** CONVENTIONS_ENABLED === "true": profile generation may run (the CLI and the Phase 4 scheduler). */
  readonly enabled: boolean;
  /** CONVENTIONS_LLM_ENABLED === "true". INERT: no LLM path is implemented (deterministic generation only); kept so the allowlisted env name and a future kill switch need no migration. */
  readonly llmEnabled: boolean;
  /** CONVENTIONS_TENANT_IDS: tenants generation may run for. */
  readonly tenantIds: readonly string[];
  /** CONVENTIONS_TOKEN_BUDGET: per-run estimated-token budget (a global default, a recorded narrowing of M4's "tenant-configured"). */
  readonly tokenBudget: number;
  /** CONVENTIONS_DISABLED_ITEMS: the per-item kill switch. Exact measured-item ids or `prefix*` (also `pattern:<id>` / `pattern:*`), removed at the next regeneration of each container. Default none. */
  readonly disabledItems: readonly string[];
  /** CONVENTIONS_PATTERNS_ENABLED === "true": architecture-pattern lines may be published (plan Phase 5). Default off; only the literal "true" enables it (read by claim assembly, R68). */
  readonly patternsEnabled: boolean;
  /** CONVENTIONS_RULES_ENABLED === "true" AND CONVENTIONS_ENABLED === "true": sourced rules are harvested and verified (candidates only; nothing is published without approval). Default off; off leaves the profile byte-identical. */
  readonly rulesEnabled: boolean;
  /** CONVENTIONS_RULES_MAX: rules in the published section, 1..50, default 30. */
  readonly rulesMax: number;
  /** CONVENTIONS_RULES_DISABLED_CLASSES: source classes switched off at runtime (comma list of class ids). A typo fails boot. */
  readonly rulesDisabledClasses: readonly RuleSourceClass[];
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

const MAX_DISABLED_ITEMS = 200;
const MAX_DISABLED_ITEM_CHARS = 200;

/**
 * A comma-separated kill-switch list. A typo in a KILL SWITCH that silently does nothing is the worst failure, so a malformed entry fails
 * boot (like a bad token budget): a `*` anywhere but the end, or an entry that is only `*`, or one over the length/count caps. An id the run never
 * produces is not an error (items depend on the repo), so unknown ids are simply inert.
 */
export function parseDisabledItems(raw: string | undefined): string[] {
  const entries = [...new Set((raw ?? "").split(",").map((e) => e.trim()).filter((e) => e.length > 0))];
  if (entries.length > MAX_DISABLED_ITEMS) throw new Error(`CONVENTIONS_DISABLED_ITEMS has more than ${MAX_DISABLED_ITEMS} entries`);
  for (const e of entries) {
    if (e.length > MAX_DISABLED_ITEM_CHARS) throw new Error(`CONVENTIONS_DISABLED_ITEMS entry is longer than ${MAX_DISABLED_ITEM_CHARS} characters`);
    if (e === "*" || e.slice(0, -1).includes("*")) throw new Error(`CONVENTIONS_DISABLED_ITEMS entries are an exact id or "prefix*" (got "${e}")`);
  }
  return entries.sort();
}

function parseRulesMax(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RULES_MAX;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RULES_CEILING) throw new Error(`CONVENTIONS_RULES_MAX must be an integer from 1 to ${MAX_RULES_CEILING} (got "${raw}")`);
  return n;
}

/** A kill switch that silently does nothing is the worst failure: an unknown class id fails boot. */
export function parseRulesDisabledClasses(raw: string | undefined): RuleSourceClass[] {
  const known = new Set<string>(RULE_CLASS_IDS);
  const ids = [...new Set((raw ?? "").split(",").map((e) => e.trim()).filter((e) => e.length > 0))];
  for (const id of ids) if (!known.has(id)) throw new Error(`CONVENTIONS_RULES_DISABLED_CLASSES has an unknown class (known: ${[...known].join(", ")})`);
  return ids.sort() as RuleSourceClass[];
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
    disabledItems: parseDisabledItems(env.CONVENTIONS_DISABLED_ITEMS),
    patternsEnabled: env.CONVENTIONS_PATTERNS_ENABLED === "true",
    rulesEnabled: env.CONVENTIONS_ENABLED === "true" && env.CONVENTIONS_RULES_ENABLED === "true",
    rulesMax: parseRulesMax(env.CONVENTIONS_RULES_MAX),
    rulesDisabledClasses: parseRulesDisabledClasses(env.CONVENTIONS_RULES_DISABLED_CLASSES),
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
  return { enabled: config.enabled, llm: "not-implemented", allowlistedTenants: config.tenantIds.length, patternsEnabled: config.patternsEnabled, disabledItems: config.disabledItems, rulesEnabled: config.rulesEnabled, rulesMax: config.rulesMax, rulesDisabledClasses: config.rulesDisabledClasses };
}
