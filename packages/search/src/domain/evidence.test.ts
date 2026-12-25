// Evidence classifier (plan-rag-gaps-2026-12.md Phase 4b): INV-E1 (mode downgrade), E2 (pure), E3 (unknown where scales differ),
// E4 (window membership, never final_score), boundary and reason-code cases.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { classifyEvidence, EVIDENCE_REASONS, NARROW_MARGIN, resolveEvidenceMode, type EvidenceInput } from "./evidence.js";

const hit = (baseScore: number, inWindow = true) => ({ baseScore, inWindow });
const dense = (over: Partial<EvidenceInput> = {}): EvidenceInput => ({ retrieval: "dense", hits: [hit(0.6), hit(0.3)], floor: 0.45, ...over });

describe("resolveEvidenceMode", () => {
  it("keeps off and observe as they are, with or without a floor", () => {
    expect(resolveEvidenceMode("off", undefined)).toEqual({ mode: "off", downgraded: false });
    expect(resolveEvidenceMode("observe", undefined)).toEqual({ mode: "observe", downgraded: false });
  });
  it("downgrades expose to observe when the floor is unset or not finite (INV-E1)", () => {
    expect(resolveEvidenceMode("expose", undefined)).toEqual({ mode: "observe", downgraded: true });
    expect(resolveEvidenceMode("expose", Number.NaN)).toEqual({ mode: "observe", downgraded: true });
  });
  it("keeps expose with a floor", () => {
    expect(resolveEvidenceMode("expose", 0.4)).toEqual({ mode: "expose", downgraded: false });
  });
});

describe("classifyEvidence", () => {
  it("is sufficient when the top in-window cosine is at or above the floor (boundary inclusive)", () => {
    expect(classifyEvidence(dense({ hits: [hit(0.45)] })).level).toBe("sufficient");
    expect(classifyEvidence(dense({ hits: [hit(0.4499)] })).level).toBe("none");
  });

  it("is none with no_results for an empty pool, before any mode check", () => {
    expect(classifyEvidence(dense({ hits: [] }))).toMatchObject({ level: "none", reasons: ["no_results"] });
    expect(classifyEvidence({ retrieval: "hybrid", hits: [] }).level).toBe("none");
  });

  it("is none with below_floor and carries the top score for the eval", () => {
    expect(classifyEvidence(dense({ hits: [hit(0.2), hit(0.1)] }))).toEqual({ level: "none", reasons: ["below_floor"], topScore: 0.2 });
  });

  it("is unknown under hybrid retrieval and multi-query, never comparing a threshold (INV-E3)", () => {
    expect(classifyEvidence({ retrieval: "hybrid", hits: [hit(0.99)], floor: 0.01 })).toMatchObject({ level: "unknown", reasons: ["hybrid_retrieval"] });
    expect(classifyEvidence({ retrieval: "multi_query", hits: [hit(0.01)], floor: 0.99 })).toMatchObject({ level: "unknown", reasons: ["multi_query"] });
  });

  it("is unknown with floor_unset when no floor is configured", () => {
    expect(classifyEvidence(dense({ floor: undefined }))).toMatchObject({ level: "unknown", reasons: ["floor_unset"] });
  });

  it("is unknown with invalid_score when no in-window score is finite (NaN, missing)", () => {
    expect(classifyEvidence(dense({ hits: [hit(Number.NaN)] })).reasons).toEqual(["invalid_score"]);
    expect(classifyEvidence(dense({ hits: [{ inWindow: true } as never] })).level).toBe("unknown");
  });

  it("ignores a finite score hiding behind an out-of-window hit: only in-window hits count (INV-E4, A15)", () => {
    expect(classifyEvidence(dense({ hits: [hit(0.9, false), hit(0.2)] }))).toMatchObject({ level: "none", reasons: ["below_floor"] });
    expect(classifyEvidence(dense({ hits: [hit(0.9, false)] }))).toMatchObject({ level: "none", reasons: ["no_in_window_hits"] });
  });

  it("reports narrow_margin as information without changing the level", () => {
    const narrow = classifyEvidence(dense({ hits: [hit(0.6), hit(0.6 - NARROW_MARGIN / 2)] }));
    expect(narrow).toMatchObject({ level: "sufficient", reasons: ["narrow_margin"] });
    expect(classifyEvidence(dense({ hits: [hit(0.6), hit(0.5)] })).reasons).toEqual([]);
  });

  it("adds none_in_scope only when scopes were sent and the page has no in-scope hit", () => {
    expect(classifyEvidence(dense({ inScopeCount: 0 }))).toMatchObject({ level: "weak", reasons: ["none_in_scope"] });
    expect(classifyEvidence(dense({ inScopeCount: 2 })).level).toBe("sufficient");
    expect(classifyEvidence(dense()).reasons).not.toContain("none_in_scope");
  });

  it("combines in_scope_count 0 with unknown", () => {
    expect(classifyEvidence({ retrieval: "hybrid", hits: [hit(0.5)], inScopeCount: 0 })).toMatchObject({ level: "unknown", reasons: ["hybrid_retrieval", "none_in_scope"] });
  });

  it("is pure: equal inputs give equal outputs and the input is not mutated (INV-E2)", () => {
    const input = dense({ inScopeCount: 0 });
    const frozen = JSON.stringify(input);
    expect(classifyEvidence(input)).toEqual(classifyEvidence(structuredClone(input)));
    expect(JSON.stringify(input)).toBe(frozen);
  });

  it("imports nothing, so it can reach no adapter or port (INV-E2)", () => {
    const source = readFileSync(new URL("./evidence.ts", import.meta.url), "utf-8");
    expect(source.split("\n").filter((line) => /^\s*import\s/.test(line))).toEqual([]);
  });

  it("only ever emits reasons from the closed set", () => {
    const outputs = [dense(), dense({ hits: [] }), dense({ floor: undefined }), dense({ inScopeCount: 0 }), { retrieval: "multi_query", hits: [hit(1)] } as EvidenceInput];
    for (const input of outputs) for (const reason of classifyEvidence(input).reasons) expect(EVIDENCE_REASONS).toContain(reason);
  });

  it("never lowers the level when the top score rises (dense, floor set)", () => {
    const rank = { none: 0, weak: 1, sufficient: 2, unknown: -1 } as const;
    for (const inScopeCount of [undefined, 0, 3]) {
      let previous = -1;
      for (let top = 0; top <= 1; top += 0.05) {
        const level = classifyEvidence(dense({ hits: [hit(top)], inScopeCount })).level;
        expect(rank[level]).toBeGreaterThanOrEqual(previous);
        previous = rank[level];
      }
    }
  });
});
