// Pure domain logic (docs/plans/plan-phase-1.md "2. llm-usage/": "PricingLookup
// (llm-usage/domain) — effective-dated row selection; pure, unit-tested").
// No port/interface here on purpose — this is plain data in, plain data out,
// so rule-testing rule 4 ("fakes/mocks only at ports") doesn't even apply:
// there is no boundary to fake, only a pure function to call directly with
// fixture rows. The Postgres adapter (adapters/postgres/pg-usage-recorder.ts)
// fetches the candidate rows for a (provider, model) pair and calls these
// functions to decide which one applies and what it costs — see that file's
// doc comment for why cost computation lives in the adapter, not here or in
// the `RecordUsage` app use case.

import type { TokenUsage } from "./token-usage.js";

/** Mirrors one row of the `llm_pricing` table (spec-llm-observability.md
 * "Data model") as a plain DTO. */
export interface PricingRow {
  provider: string;
  model: string;
  inputCostPer1k: number;
  outputCostPer1k: number;
  /** `null`/`undefined` = same rate as `inputCostPer1k` (spec's "NULL = same
   * as input rate"). */
  cachedInputCostPer1k?: number | null;
  /** ISO-8601 timestamp. */
  effectiveFrom: string;
}

/**
 * Selects the pricing row with the greatest `effectiveFrom` at-or-before
 * `at`, from a set of rows already scoped to one (provider, model) pair.
 * Returns `null` if no row is effective yet at `at` — an unpriced call, not
 * an error (spec-llm-observability.md "Cost computation": "an unpriced model
 * ... must never block usage from being recorded").
 */
export function selectEffectivePricing(
  rows: readonly PricingRow[],
  at: Date,
): PricingRow | null {
  let selected: PricingRow | null = null;
  let selectedAt = -Infinity;

  for (const row of rows) {
    const effectiveFrom = new Date(row.effectiveFrom).getTime();
    if (Number.isNaN(effectiveFrom) || effectiveFrom > at.getTime()) {
      continue;
    }
    if (effectiveFrom > selectedAt) {
      selected = row;
      selectedAt = effectiveFrom;
    }
  }

  return selected;
}

/**
 * Computes cost in USD for a token-usage entry given the already-selected
 * pricing row. Returns `null` (never throws) if no pricing row is available
 * — absence of a price is not an error (spec-llm-observability.md "Cost
 * computation").
 *
 * JUDGMENT CALL (no spec text fixes the exact formula): `cachedInputTokens`
 * is treated as a SUBSET of `inputTokens` (the common provider convention —
 * a cache hit is still an input token, just billed at a different, usually
 * cheaper, rate), not additive to it. Cost is therefore:
 *   (inputTokens - cachedInputTokens) * inputCostPer1k / 1000
 *   + cachedInputTokens * cachedInputCostPer1k / 1000  (falling back to
 *     inputCostPer1k when the catalog row has no cached rate)
 *   + outputTokens * outputCostPer1k / 1000
 */
export function computeCostUsd(pricing: PricingRow | null, usage: TokenUsage): number | null {
  if (!pricing) {
    return null;
  }

  const cachedTokens = usage.cachedInputTokens ?? 0;
  const uncachedInputTokens = Math.max(usage.inputTokens - cachedTokens, 0);
  const cachedRate = pricing.cachedInputCostPer1k ?? pricing.inputCostPer1k;

  return (
    (uncachedInputTokens / 1000) * pricing.inputCostPer1k +
    (cachedTokens / 1000) * cachedRate +
    (usage.outputTokens / 1000) * pricing.outputCostPer1k
  );
}
