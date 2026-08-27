// Unit majority for llm-usage/'s PricingLookup logic (docs/plans/plan-phase-1.md
// "2. llm-usage/" Tests: "PricingLookup effective-dated selection (correct
// row for a timestamp; NULL when uncovered, never throws)"). Pure functions,
// no port to fake (rule-testing rule 4 doesn't even apply — there's no
// boundary here) — plain fixture data in, plain data out.

import { describe, expect, it } from "vitest";

import { computeCostUsd, selectEffectivePricing, type PricingRow } from "./pricing.js";

const OLD_PRICE: PricingRow = {
  provider: "bedrock",
  model: "claude-x",
  inputCostPer1k: 0.003,
  outputCostPer1k: 0.015,
  effectiveFrom: "2026-01-01T00:00:00.000Z",
};

const NEW_PRICE: PricingRow = {
  provider: "bedrock",
  model: "claude-x",
  inputCostPer1k: 0.002,
  outputCostPer1k: 0.01,
  cachedInputCostPer1k: 0.0005,
  effectiveFrom: "2026-06-01T00:00:00.000Z",
};

describe("selectEffectivePricing", () => {
  it("picks the row with the greatest effectiveFrom at or before the given timestamp", () => {
    const at = new Date("2026-07-01T00:00:00.000Z");

    expect(selectEffectivePricing([OLD_PRICE, NEW_PRICE], at)).toEqual(NEW_PRICE);
  });

  it("falls back to an earlier row when the newer one isn't effective yet", () => {
    const at = new Date("2026-03-01T00:00:00.000Z");

    expect(selectEffectivePricing([OLD_PRICE, NEW_PRICE], at)).toEqual(OLD_PRICE);
  });

  it("returns null (never throws) when no row is effective yet at the given timestamp", () => {
    const at = new Date("2025-01-01T00:00:00.000Z");

    expect(() => selectEffectivePricing([OLD_PRICE, NEW_PRICE], at)).not.toThrow();
    expect(selectEffectivePricing([OLD_PRICE, NEW_PRICE], at)).toBeNull();
  });

  it("returns null when given no candidate rows at all", () => {
    expect(selectEffectivePricing([], new Date())).toBeNull();
  });

  it("treats an exact effectiveFrom match as effective", () => {
    const at = new Date(NEW_PRICE.effectiveFrom);

    expect(selectEffectivePricing([OLD_PRICE, NEW_PRICE], at)).toEqual(NEW_PRICE);
  });
});

describe("computeCostUsd", () => {
  it("returns null (never throws) when no pricing row is available", () => {
    expect(() =>
      computeCostUsd(null, { inputTokens: 1000, outputTokens: 1000 }),
    ).not.toThrow();
    expect(computeCostUsd(null, { inputTokens: 1000, outputTokens: 1000 })).toBeNull();
  });

  it("computes cost from input and output tokens with no cache hits", () => {
    const cost = computeCostUsd(OLD_PRICE, { inputTokens: 1000, outputTokens: 1000 });

    expect(cost).toBeCloseTo(0.003 + 0.015, 10);
  });

  it("bills cached input tokens at the cached rate, treating them as a subset of inputTokens", () => {
    const cost = computeCostUsd(NEW_PRICE, {
      inputTokens: 1000,
      outputTokens: 0,
      cachedInputTokens: 400,
    });

    // 600 uncached @ 0.002/1k + 400 cached @ 0.0005/1k
    const expected = (600 / 1000) * 0.002 + (400 / 1000) * 0.0005;
    expect(cost).toBeCloseTo(expected, 10);
  });

  it("falls back to the input rate for cached tokens when the catalog has no cached rate", () => {
    const cost = computeCostUsd(OLD_PRICE, {
      inputTokens: 1000,
      outputTokens: 0,
      cachedInputTokens: 400,
    });

    // OLD_PRICE has no cachedInputCostPer1k -> cached tokens billed at the
    // input rate, so this is equivalent to no cache distinction at all.
    expect(cost).toBeCloseTo((1000 / 1000) * 0.003, 10);
  });
});
