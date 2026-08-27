// Unit tests for the deterministic pre-filter scorer (spec-reconciliation.md
// decision 2). Pure function, fixed inputs, no fakes/mocks needed
// (rule-testing rule 4 doesn't even apply here — there's no port).

import { describe, expect, it } from "vitest";

import { meetsPreFilterThreshold, scorePreFilterCandidate } from "./pre-filter.js";

const NOW = new Date("2026-08-06T00:00:00.000Z");

describe("scorePreFilterCandidate", () => {
  it("scores a fresh, high-trust fact with no fan-in and no prior flag low", () => {
    const score = scorePreFilterCandidate(
      { similarity: 0.5, fanIn: 0 },
      { assertedAt: "2026-08-05T00:00:00.000Z", effectiveUntil: null, trustTier: 1 },
      false,
      NOW,
    );

    // similarity contributes 0.4*0.5 = 0.2; age/trust/fanIn/priorFlag all ~0
    expect(score).toBeLessThan(0.3);
    expect(score).toBeGreaterThanOrEqual(0);
  });

  it("scores a stale, low-trust fact with high fan-in and a prior flag high", () => {
    const score = scorePreFilterCandidate(
      { similarity: 1, fanIn: 20 },
      { assertedAt: "2020-01-01T00:00:00.000Z", effectiveUntil: null, trustTier: 3 },
      true,
      NOW,
    );

    // every component saturates: similarity 0.4, age 0.2, trust 0.15,
    // fanIn 0.15, priorFlag 0.1 => 1.0
    expect(score).toBeCloseTo(1.0, 5);
  });

  it("treats a fact with an explicit effectiveUntil as having zero age contribution regardless of how old assertedAt is", () => {
    const withEffectiveUntil = scorePreFilterCandidate(
      { similarity: 0.5, fanIn: 0 },
      { assertedAt: "2015-01-01T00:00:00.000Z", effectiveUntil: "2030-01-01T00:00:00.000Z", trustTier: 1 },
      false,
      NOW,
    );
    const withoutEffectiveUntil = scorePreFilterCandidate(
      { similarity: 0.5, fanIn: 0 },
      { assertedAt: "2015-01-01T00:00:00.000Z", effectiveUntil: null, trustTier: 1 },
      false,
      NOW,
    );

    expect(withEffectiveUntil).toBeLessThan(withoutEffectiveUntil);
  });

  it("higher trust tier number (lower trust) scores at least as high as a lower trust tier number, all else equal", () => {
    const tier1 = scorePreFilterCandidate(
      { similarity: 0.5, fanIn: 0 },
      { assertedAt: NOW.toISOString(), effectiveUntil: null, trustTier: 1 },
      false,
      NOW,
    );
    const tier3 = scorePreFilterCandidate(
      { similarity: 0.5, fanIn: 0 },
      { assertedAt: NOW.toISOString(), effectiveUntil: null, trustTier: 3 },
      false,
      NOW,
    );

    expect(tier3).toBeGreaterThan(tier1);
  });

  it("never exceeds 1 even with out-of-range similarity/fanIn inputs", () => {
    const score = scorePreFilterCandidate(
      { similarity: 5, fanIn: 1000 },
      { assertedAt: "2000-01-01T00:00:00.000Z", effectiveUntil: null, trustTier: 3 },
      true,
      NOW,
    );

    expect(score).toBeLessThanOrEqual(1);
  });

  it("is deterministic — identical inputs always produce identical output", () => {
    const input = {
      candidate: { similarity: 0.62, fanIn: 4 },
      fact: { assertedAt: "2025-01-01T00:00:00.000Z", effectiveUntil: null, trustTier: 2 as const },
      priorFlag: false,
    };

    const first = scorePreFilterCandidate(input.candidate, input.fact, input.priorFlag, NOW);
    const second = scorePreFilterCandidate(input.candidate, input.fact, input.priorFlag, NOW);

    expect(first).toBe(second);
  });
});

describe("scorePreFilterCandidate NaN safety", () => {
  it("treats a NaN similarity as a zero contribution rather than propagating NaN through the score", () => {
    const score = scorePreFilterCandidate(
      { similarity: Number.NaN, fanIn: 0 },
      { assertedAt: NOW.toISOString(), effectiveUntil: null, trustTier: 1 },
      false,
      NOW,
    );

    expect(score).toBe(0);
  });

  it("treats an unparseable assertedAt as zero age contribution rather than propagating NaN through the score", () => {
    const score = scorePreFilterCandidate(
      { similarity: 0, fanIn: 0 },
      { assertedAt: "not-a-real-date", effectiveUntil: null, trustTier: 1 },
      false,
      NOW,
    );

    expect(score).toBe(0);
  });
});

describe("scorePreFilterCandidate component weighting — exact values", () => {
  it("weights the trust-tier component as (trustTier - 1) / 2, not a multiple of it", () => {
    // trustTier 2 => trust component 0.5 => contributes WEIGHT_TRUST_TIER (0.15) * 0.5.
    // Every other component is zeroed (assertedAt === now, similarity 0, fanIn 0, no prior flag),
    // so this isolates the trust-tier arithmetic exactly.
    const score = scorePreFilterCandidate(
      { similarity: 0, fanIn: 0 },
      { assertedAt: NOW.toISOString(), effectiveUntil: null, trustTier: 2 },
      false,
      NOW,
    );

    expect(score).toBeCloseTo(0.075, 10);
  });

  it("weights the fan-in component as fanIn / FAN_IN_SATURATION_COUNT, not a multiple of it", () => {
    // fanIn 5 (saturation count 10) => fan-in component 0.5 => contributes WEIGHT_FAN_IN (0.15) * 0.5.
    // Every other component is zeroed the same way as the trust-tier test above.
    const score = scorePreFilterCandidate(
      { similarity: 0, fanIn: 5 },
      { assertedAt: NOW.toISOString(), effectiveUntil: null, trustTier: 1 },
      false,
      NOW,
    );

    expect(score).toBeCloseTo(0.075, 10);
  });
});

describe("meetsPreFilterThreshold", () => {
  it("is inclusive at the boundary — a score exactly equal to the threshold proceeds", () => {
    expect(meetsPreFilterThreshold(0.5, 0.5)).toBe(true);
  });

  it("returns true when the score is above the threshold", () => {
    expect(meetsPreFilterThreshold(0.7, 0.5)).toBe(true);
  });

  it("returns false when the score is below the threshold", () => {
    expect(meetsPreFilterThreshold(0.3, 0.5)).toBe(false);
  });
});
