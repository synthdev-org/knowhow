// Per-tenant costing settings for the shared-memory observations job (spec-shared-memory.md P4-D1 to P4-D6). Pure: the one
// validator every writer (accounts/ wrapper, Pg store) shares, so bounds live in one place and the migration CHECKs mirror them.

export const MODEL_TIERS = ["general", "indexing"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const SPEND_PERIODS = ["daily", "monthly"] as const;
export type SpendPeriod = (typeof SPEND_PERIODS)[number];

export interface MemoryCostingSettings {
  observationsEnabled: boolean;
  /** Capture kill switch (plan-memory-auto-capture D5): false makes the server refuse `capture/` notes. Default true; fails closed on a read error. */
  captureAllowed: boolean;
  /** Integer micro-USD (1 USD = 1,000,000); null = no spend limit (the per-run token cap is then the only guard). */
  spendLimitMicroUsd: number | null;
  period: SpendPeriod;
  perRunTokenCap: number | null;
  modelTier: ModelTier;
  /** null = use `modelTier`. */
  groupingModelTier: ModelTier | null;
  beliefModelTier: ModelTier | null;
  clusterSizeCap: number;
  minIntervalMinutes: number;
  /** null = no tenant TTL (the env default, then none, applies). */
  defaultTtlDays: number | null;
  llmConcurrency: number;
  /** Percentage of the spend limit at which to alert; null = no alert. */
  alertPct: number | null;
  /** Reflect consent (RF-D5): when false no note is sent to the model by `knowhow_reflect`. Default false. */
  reflectEnabled: boolean;
  /** Reflect's own spend limit (micro-USD per `period`, summed over call site `memory_reflect`); null = none, and enabling reflect requires one. */
  reflectSpendLimitMicroUsd: number | null;
  /** Per-member calls per minute (the hourly cap is ten times this). */
  reflectMemberRatePerMin: number;
}

export type MemoryCostingPatch = { [K in keyof MemoryCostingSettings]?: MemoryCostingSettings[K] };

/** Read-only run figures, written only by the Phase 5 job (P4-D5). */
export interface MemoryCostingLastRun {
  lastRunAt: string | null;
  lastStopReason: string | null;
  lastRunNotesProcessed: number | null;
}

export const DEFAULT_MEMORY_COSTING: Readonly<MemoryCostingSettings> = Object.freeze({
  observationsEnabled: false,
  captureAllowed: true,
  spendLimitMicroUsd: null,
  period: "monthly",
  perRunTokenCap: null,
  modelTier: "indexing",
  groupingModelTier: null,
  beliefModelTier: null,
  clusterSizeCap: 20,
  minIntervalMinutes: 1440,
  defaultTtlDays: null,
  llmConcurrency: 1,
  alertPct: null,
  reflectEnabled: false,
  reflectSpendLimitMicroUsd: null,
  reflectMemberRatePerMin: 6,
});

export const MEMORY_COSTING_FIELDS = Object.keys(DEFAULT_MEMORY_COSTING) as readonly (keyof MemoryCostingSettings)[];

const MAX_MICRO_USD = 10_000_000_000_000; // 10 million USD; far below Number.MAX_SAFE_INTEGER

type Rule = (v: unknown) => boolean;
const bool: Rule = (v) => typeof v === "boolean";
const int = (min: number, max: number): Rule => (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const oneOf = (set: readonly string[]): Rule => (v) => typeof v === "string" && set.includes(v);
const orNull = (r: Rule): Rule => (v) => v === null || r(v);

const RULES: Record<keyof MemoryCostingSettings, Rule> = {
  observationsEnabled: bool,
  captureAllowed: bool,
  spendLimitMicroUsd: orNull(int(0, MAX_MICRO_USD)),
  period: oneOf(SPEND_PERIODS),
  perRunTokenCap: orNull(int(1, 100_000_000)),
  modelTier: oneOf(MODEL_TIERS),
  groupingModelTier: orNull(oneOf(MODEL_TIERS)),
  beliefModelTier: orNull(oneOf(MODEL_TIERS)),
  clusterSizeCap: int(2, 200),
  minIntervalMinutes: int(1, 525_600),
  defaultTtlDays: orNull(int(1, 3650)),
  llmConcurrency: int(1, 16),
  alertPct: orNull(int(1, 99)),
  reflectEnabled: bool,
  reflectSpendLimitMicroUsd: orNull(int(0, MAX_MICRO_USD)),
  reflectMemberRatePerMin: int(1, 600),
};

// A Map (not bracket access) so an arbitrary caller-supplied key can never reach a prototype property.
const RULE_BY_FIELD: ReadonlyMap<string, Rule> = new Map(Object.entries(RULES));

type ValidationReason = "unknown_field" | "invalid" | "empty_patch";
export type MemoryCostingValidation =
  | { ok: true; patch: MemoryCostingPatch }
  | { ok: false; errors: { field: string; reason: ValidationReason }[] };

function fieldProblem(field: string, value: unknown): ValidationReason | null {
  const rule = RULE_BY_FIELD.get(field);
  if (rule === undefined) return "unknown_field";
  return rule(value) ? null : "invalid";
}

/**
 * Validates a partial update. `undefined` values are dropped (field untouched); `null` is valid only on nullable fields
 * and clears them. Unknown keys and an empty patch are rejected, so a typo never reads as a successful no-op.
 */
export function validateMemoryCostingPatch(input: unknown): MemoryCostingValidation {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: [{ field: "", reason: "invalid" }] };
  }
  const errors: { field: string; reason: ValidationReason }[] = [];
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    const reason = fieldProblem(k, v);
    if (reason) errors.push({ field: k, reason });
    else patch[k] = v;
  }
  if (errors.length === 0 && Object.keys(patch).length === 0) errors.push({ field: "", reason: "empty_patch" });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, patch: patch as MemoryCostingPatch };
}

export class MemoryCostingValidationError extends Error {
  constructor(readonly errors: readonly { field: string; reason: string }[]) {
    super(`invalid memory costing settings: ${errors.map((e) => `${e.field || "(body)"}:${e.reason}`).join(", ")}`);
    this.name = "MemoryCostingValidationError";
  }
}
