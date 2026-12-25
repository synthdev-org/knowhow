// isInWindow / assessEvidence tables (plan-rag-gaps-2026-12.md Phase 4, A15): every window state against asOf, null context, recurrence,
// includeHistory, and how the three combine into the classifier's input.
import type { FactContext } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

import { assessEvidence, isInWindow, type EvidenceCandidate } from "./annotate-evidence.js";

const ASOF = "2026-07-24T00:00:00Z";
const fc = (over: Partial<FactContext>): FactContext => ({
  scopes: [], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [], ...over,
});

describe("isInWindow", () => {
  it.each<[string, FactContext | null, boolean]>([
    ["no fact context", null, true],
    ["no window at all", fc({}), true],
    ["current (from in the past, open end)", fc({ effectiveFrom: "2026-01-01T00:00:00Z" }), true],
    ["open start, until in the future", fc({ effectiveUntil: "2027-01-01T00:00:00Z" }), true],
    ["from in the past, until in the future", fc({ effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: "2027-01-01T00:00:00Z" }), true],
    ["expired", fc({ effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: "2026-02-01T00:00:00Z" }), false],
    ["expired with an open start", fc({ effectiveUntil: "2026-02-01T00:00:00Z" }), false],
    ["future (not yet effective)", fc({ effectiveFrom: "2027-01-01T00:00:00Z" }), false],
    ["from exactly asOf (inclusive)", fc({ effectiveFrom: ASOF }), true],
    ["until exactly asOf (inclusive)", fc({ effectiveUntil: ASOF }), true],
    ["one second before the window starts", fc({ effectiveFrom: "2026-07-24T00:00:01Z" }), false],
    ["until one second before asOf", fc({ effectiveUntil: "2026-07-23T23:59:59Z" }), false],
    ["recurring and expired counts as in-window (the SQL filter owns seasonality)", fc({ recurrence: "annual", effectiveUntil: "2026-01-15T00:00:00Z" }), true],
    ["recurring and in the future counts as in-window", fc({ recurrence: "annual", effectiveFrom: "2027-01-01T00:00:00Z" }), true],
  ])("%s", (_name, fact, expected) => {
    expect(isInWindow(ASOF, fact)).toBe(expected);
  });
});

describe("assessEvidence", () => {
  const candidate = (baseScore: number, factContext: FactContext | null): EvidenceCandidate => ({ baseScore, factContext });
  const args = (candidates: EvidenceCandidate[], over: Partial<Parameters<typeof assessEvidence>[0]> = {}) => ({
    includeHistory: false, candidates, asOf: ASOF, retrieval: "dense" as const, floor: 0.5, inScopeCount: undefined, ...over,
  });
  const expired = fc({ effectiveUntil: "2026-02-01T00:00:00Z" });
  const future = fc({ effectiveFrom: "2027-01-01T00:00:00Z" });

  it("drops expired and future facts from the evidence unless history was asked for", () => {
    expect(assessEvidence(args([candidate(0.9, expired), candidate(0.9, future)]))).toMatchObject({ level: "none", reasons: ["no_in_window_hits"] });
    expect(assessEvidence(args([candidate(0.9, expired), candidate(0.9, future)], { includeHistory: true }))).toMatchObject({ level: "sufficient" });
  });

  it("a high out-of-window score never lifts a weak in-window one over the floor", () => {
    expect(assessEvidence(args([candidate(0.95, expired), candidate(0.2, fc({}))]))).toMatchObject({ level: "none", reasons: ["below_floor"], topScore: 0.2 });
  });

  it("a hit with no fact context counts as in-window", () => {
    expect(assessEvidence(args([candidate(0.8, null)])).level).toBe("sufficient");
  });

  it("passes retrieval, floor and the in-scope count through to the classifier", () => {
    expect(assessEvidence(args([candidate(0.8, null)], { retrieval: "hybrid" }))).toMatchObject({ level: "unknown", reasons: ["hybrid_retrieval"] });
    expect(assessEvidence(args([candidate(0.8, null)], { floor: undefined }))).toMatchObject({ level: "unknown", reasons: ["floor_unset"] });
    expect(assessEvidence(args([candidate(0.8, null)], { inScopeCount: 0 }))).toMatchObject({ level: "weak", reasons: ["none_in_scope"] });
  });

  it("reads only the candidates it is given, in any order (the pool order does not matter)", () => {
    const pool = [candidate(0.2, null), candidate(0.8, null), candidate(0.795, null)];
    expect(assessEvidence(args(pool)).reasons).toEqual(assessEvidence(args([...pool].reverse())).reasons);
    expect(assessEvidence(args(pool)).reasons).toEqual(["narrow_margin"]);
  });
});
