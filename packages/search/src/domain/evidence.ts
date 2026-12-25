// Insufficient-evidence classifier (plan-rag-gaps-2026-12.md Phase 4b, INV-E1..E6). Pure, no I/O (INV-E2): equal inputs give
// equal outputs. It reads the PRE-POLICY dense cosine (`baseScore`) and window membership, never `final_score` (INV-E4: the
// ranking multipliers include one exact zero and out-of-window facts keep full weight, A15). Under hybrid retrieval or
// multi-query `baseScore` is not a cosine (rank fusion / arm max, A14), so the level is `unknown` there and no threshold is
// ever compared against a non-cosine score (INV-E3). It is advisory: it never changes results, order or cursors (INV-E6).
//
// This is a THIRD abstention threshold, on a different scale from `SEARCH_LOW_SCORE_FLOOR` (final score, logs only) and
// `SynthesizeAnswer`'s 0.3 (final score, wiki Ask). Those two are untouched (plan A16, Q11).

export type EvidenceLevel = "sufficient" | "weak" | "none" | "unknown";
export const EVIDENCE_LEVELS: readonly EvidenceLevel[] = ["sufficient", "weak", "none", "unknown"];

/** Closed code set (INV-X2): the only values `reasons` may hold. */
export const EVIDENCE_REASONS = [
  "no_results",
  "hybrid_retrieval",
  "multi_query",
  "floor_unset",
  "invalid_score",
  "no_in_window_hits",
  "below_floor",
  "none_in_scope",
  "narrow_margin",
] as const;
export type EvidenceReason = (typeof EVIDENCE_REASONS)[number];

export type EvidenceMode = "off" | "observe" | "expose";

/**
 * Rank-1 to rank-2 cosine gap under which `narrow_margin` is reported. 0.01 is the measured p10 of the gap on the harness
 * corpus (research-rag-gaps-baselines-2026-12-25.md (b), 0.009). Informational only: it never changes the level.
 */
export const NARROW_MARGIN = 0.01;

/** `expose` without a floor would publish an uncalibrated level, so it runs as `observe` (INV-E1); never a startup failure. */
export function resolveEvidenceMode(mode: EvidenceMode, floor: number | undefined): { mode: EvidenceMode; downgraded: boolean } {
  if (mode === "expose" && (floor === undefined || !Number.isFinite(floor))) {
    return { mode: "observe", downgraded: true };
  }
  return { mode, downgraded: false };
}

export interface EvidenceHit {
  /** Pre-policy score as the index returned it: `1 - cosine distance` on the dense path. */
  baseScore: number;
  /** Whether the fact's validity window contains `asOf` (a hit with no window is in-window). */
  inWindow: boolean;
}

export interface EvidenceInput {
  retrieval: "dense" | "hybrid" | "multi_query";
  /** The retrieved pool before ranking, any order. */
  hits: readonly EvidenceHit[];
  floor?: number;
  /** Hits on the returned page that are not scope `other`; present only when the caller sent scopes. */
  inScopeCount?: number;
}

export interface EvidenceAssessment {
  level: EvidenceLevel;
  reasons: EvidenceReason[];
  /** Best finite in-window pre-policy score; observation only (the eval and logs), never on the wire. */
  topScore?: number;
}

export function classifyEvidence(input: EvidenceInput): EvidenceAssessment {
  if (input.hits.length === 0) {
    return { level: "none", reasons: ["no_results"] };
  }
  const scopeReasons: EvidenceReason[] = input.inScopeCount === 0 ? ["none_in_scope"] : [];

  if (input.retrieval === "hybrid") return { level: "unknown", reasons: ["hybrid_retrieval", ...scopeReasons] };
  if (input.retrieval === "multi_query") return { level: "unknown", reasons: ["multi_query", ...scopeReasons] };

  const inWindow = input.hits.filter((hit) => hit.inWindow);
  if (inWindow.length === 0) return { level: "none", reasons: ["no_in_window_hits", ...scopeReasons] };

  const scores = inWindow.map((hit) => hit.baseScore).filter((score) => Number.isFinite(score)).sort((a, b) => b - a);
  const top = scores.at(0);
  if (top === undefined) return { level: "unknown", reasons: ["invalid_score", ...scopeReasons] };
  if (input.floor === undefined || !Number.isFinite(input.floor)) return { level: "unknown", reasons: ["floor_unset", ...scopeReasons], topScore: top };
  if (top < input.floor) return { level: "none", reasons: ["below_floor", ...scopeReasons], topScore: top };

  const second = scores.at(1);
  const reasons: EvidenceReason[] = [...(second !== undefined && top - second < NARROW_MARGIN ? (["narrow_margin"] as const) : []), ...scopeReasons];
  return { level: input.inScopeCount === 0 ? "weak" : "sufficient", reasons, topScore: top };
}
