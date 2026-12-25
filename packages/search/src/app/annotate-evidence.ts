/* eslint-disable @typescript-eslint/no-redundant-type-constituents -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Evidence annotator (plan-rag-gaps-2026-12.md Phase 4c, S1): an independent function called in order from
// `Search.executeUnobserved`, with its own switch, beside the scope annotator. Maps the retrieved pool to classifier input;
// reads only pre-policy `baseScore` and each fact's validity window, never `final_score` (INV-E4).
import type { FactContext } from "@knowhow/indexing";

import { classifyEvidence, type EvidenceAssessment } from "../domain/evidence.js";

export interface EvidenceCandidate {
  baseScore: number;
  factContext: FactContext | null;
}

/**
 * Plain fixed-window membership against `asOf`, the same bounds rule as indexing's `isWithinTemporalWindow`. A recurring fact
 * counts as in-window: the seasonal rule already ran inside the SQL filter and is not duplicated here.
 * shortcut: a recurring fact admitted by includeExpired while out of season is miscounted in-window; fine until evidence is
 * calibrated on a corpus that mixes recurring windows with history queries.
 */
export function isInWindow(asOf: string, fact: FactContext | null): boolean {
  if (fact === null || fact.recurrence !== null) return true;
  const asOfMs = Date.parse(asOf);
  if (fact.effectiveFrom !== null && Date.parse(fact.effectiveFrom) > asOfMs) return false;
  if (fact.effectiveUntil !== null && Date.parse(fact.effectiveUntil) < asOfMs) return false;
  return true;
}

export function assessEvidence(args: {
  /** `includeExpired || includePastExpired`: retrieval already admitted expired facts on purpose, so none is out of window. */
  includeHistory: boolean;
  candidates: readonly EvidenceCandidate[];
  asOf: string;
  retrieval: "dense" | "hybrid" | "multi_query";
  floor: number | undefined;
  inScopeCount: number | undefined;
}): EvidenceAssessment {
  return classifyEvidence({
    retrieval: args.retrieval,
    hits: args.candidates.map((candidate) => ({ baseScore: candidate.baseScore, inWindow: args.includeHistory || isInWindow(args.asOf, candidate.factContext) })),
    ...(args.floor !== undefined ? { floor: args.floor } : {}),
    ...(args.inScopeCount !== undefined ? { inScopeCount: args.inScopeCount } : {}),
  });
}
