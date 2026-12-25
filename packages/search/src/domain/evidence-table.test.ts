// Evidence classifier tables (plan-rag-gaps-2026-12.md Phase 4, INV-E1..E3, X2): the closed reason set is exactly what is reachable,
// NARROW_MARGIN is informational and strict at its boundary, and the rule order (precedence) is pinned row by row.
import { describe, expect, it } from "vitest";

import { classifyEvidence, EVIDENCE_REASONS, NARROW_MARGIN, type EvidenceHit, type EvidenceInput, type EvidenceReason } from "./evidence.js";

const hit = (baseScore: number, inWindow = true): EvidenceHit => ({ baseScore, inWindow });
const dense = (over: Partial<EvidenceInput> = {}): EvidenceInput => ({ retrieval: "dense", hits: [hit(0.7), hit(0.4)], floor: 0.5, ...over });

describe("closed reason set", () => {
  it("lists each reason once", () => {
    expect(new Set(EVIDENCE_REASONS).size).toBe(EVIDENCE_REASONS.length);
  });

  it("every reason in the set is reachable and nothing outside it is ever produced", () => {
    const outputs = [
      classifyEvidence(dense({ hits: [] })),
      classifyEvidence({ retrieval: "hybrid", hits: [hit(0.7)] }),
      classifyEvidence({ retrieval: "multi_query", hits: [hit(0.7)] }),
      classifyEvidence(dense({ floor: undefined })),
      classifyEvidence(dense({ hits: [hit(Number.NaN)] })),
      classifyEvidence(dense({ hits: [hit(0.9, false)] })),
      classifyEvidence(dense({ hits: [hit(0.3)] })),
      classifyEvidence(dense({ inScopeCount: 0 })),
      classifyEvidence(dense({ hits: [hit(0.7), hit(0.695)] })),
    ];
    const seen = new Set<EvidenceReason>(outputs.flatMap((o) => o.reasons));
    expect([...seen].sort()).toEqual([...EVIDENCE_REASONS].sort());
  });
});

describe("NARROW_MARGIN", () => {
  it("is 0.01 and informational: it never changes the level", () => {
    expect(NARROW_MARGIN).toBe(0.01);
    expect(classifyEvidence(dense({ hits: [hit(0.7), hit(0.7)] })).level).toBe("sufficient");
    expect(classifyEvidence(dense({ hits: [hit(0.7), hit(0.1)] })).level).toBe("sufficient");
  });

  it.each([
    ["a gap of zero", 0, true],
    ["a gap just inside the margin", NARROW_MARGIN * 0.5, true],
    ["a gap of 0.009", 0.009, true],
    ["a gap just over the margin", 0.011, false],
    ["a wide gap", 0.2, false],
  ])("%s: narrow_margin=%s", (_name, gap, narrow) => {
    const reasons = classifyEvidence(dense({ hits: [hit(0.7), hit(0.7 - gap)] })).reasons;
    expect(reasons.includes("narrow_margin")).toBe(narrow);
  });

  it("needs a second finite in-window score: one hit, an out-of-window runner-up and a NaN runner-up are never narrow", () => {
    expect(classifyEvidence(dense({ hits: [hit(0.7)] })).reasons).not.toContain("narrow_margin");
    expect(classifyEvidence(dense({ hits: [hit(0.7), hit(0.699, false)] })).reasons).not.toContain("narrow_margin");
    expect(classifyEvidence(dense({ hits: [hit(0.7), hit(Number.NaN)] })).reasons).not.toContain("narrow_margin");
  });

  it("is not reported for a below-floor or unknown level (it only qualifies a sufficient or weak one)", () => {
    expect(classifyEvidence(dense({ hits: [hit(0.4), hit(0.4)] })).reasons).toEqual(["below_floor"]);
    expect(classifyEvidence(dense({ floor: undefined, hits: [hit(0.7), hit(0.7)] })).reasons).toEqual(["floor_unset"]);
  });
});

describe("rule precedence", () => {
  it.each<[string, EvidenceInput, string, EvidenceReason[]]>([
    ["no results beats hybrid", { retrieval: "hybrid", hits: [] }, "none", ["no_results"]],
    ["no results beats an in-scope count of zero", { retrieval: "dense", hits: [], inScopeCount: 0 }, "none", ["no_results"]],
    ["hybrid beats a missing floor", { retrieval: "hybrid", hits: [hit(0.9)] }, "unknown", ["hybrid_retrieval"]],
    ["hybrid beats no in-window hit", { retrieval: "hybrid", hits: [hit(0.9, false)], floor: 0.5 }, "unknown", ["hybrid_retrieval"]],
    ["multi-query beats below floor", { retrieval: "multi_query", hits: [hit(0.1)], floor: 0.5 }, "unknown", ["multi_query"]],
    ["no in-window hit beats a missing floor", dense({ hits: [hit(0.9, false)], floor: undefined }), "none", ["no_in_window_hits"]],
    ["an invalid score beats a missing floor", dense({ hits: [hit(Number.POSITIVE_INFINITY)], floor: undefined }), "unknown", ["invalid_score"]],
    ["a missing floor beats below floor", dense({ hits: [hit(0.1)], floor: undefined }), "unknown", ["floor_unset"]],
    ["a non-finite floor is a missing floor", dense({ floor: Number.NaN }), "unknown", ["floor_unset"]],
    ["below floor is none even with in-scope zero", dense({ hits: [hit(0.1)], inScopeCount: 0 }), "none", ["below_floor", "none_in_scope"]],
    ["in-scope zero downgrades a sufficient result to weak", dense({ inScopeCount: 0 }), "weak", ["none_in_scope"]],
    ["narrow margin comes before none_in_scope", dense({ hits: [hit(0.7), hit(0.699)], inScopeCount: 0 }), "weak", ["narrow_margin", "none_in_scope"]],
  ])("%s", (_name, input, level, reasons) => {
    expect(classifyEvidence(input)).toMatchObject({ level, reasons });
  });

  it("an in-scope count above zero or absent adds nothing", () => {
    expect(classifyEvidence(dense({ inScopeCount: 3 })).reasons).toEqual([]);
    expect(classifyEvidence(dense()).reasons).toEqual([]);
  });

  it("negative and above-one finite scores are valid numbers, not invalid_score", () => {
    expect(classifyEvidence(dense({ hits: [hit(-0.2)], floor: -0.5 })).level).toBe("sufficient");
    expect(classifyEvidence(dense({ hits: [hit(1.4)], floor: 0.5 })).level).toBe("sufficient");
  });

  it("the floor boundary is inclusive and the level depends only on the best in-window score", () => {
    expect(classifyEvidence(dense({ hits: [hit(0.5)], floor: 0.5 })).level).toBe("sufficient");
    expect(classifyEvidence(dense({ hits: [hit(0.2), hit(0.5), hit(0.1)], floor: 0.5 })).level).toBe("sufficient");
  });
});
