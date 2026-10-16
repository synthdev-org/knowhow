// Freeze-#1 contract (docs/plans/plan-phase-1.md "5. enrichment/"; canonical
// register: docs/plans/plan-seams.md). Owned here per architecture rule 3
// ("ports are interfaces owned by the domain, not the adapter") and split
// into two narrow per-consumer ports per architecture rule 14 ("several
// narrow, purpose-built ports, one per real consumer relationship") and
// spec-modules.md's 2026-07-23 amendment — never one god-interface, even
// though a single implementation class backs both.

import type {
  AnswerSynthesisInput,
  AnswerSynthesisResult,
  ChunkEnrichment,
  EntityExtraction,
  ExtractedProposition,
  HypotheticalAnswerResult,
  PageSynthesisInput,
} from "./dtos.js";

// Ingest arm — consumed by indexing/ only. Every method takes a required
// tenantID (never inferred/defaulted) purely for LLM usage attribution: the
// implementation constructs the richer LlmCallContext { tenantId, callSite }
// internally when it calls down into ChatModel — callers here only ever
// thread the plain tenant id.
//
// ALL FIVE methods are declared per freeze #1's full signature and are now
// fully implemented (Phase 5 shipped extractPropositions/summarizeCluster/
// extractEntities/summarizeCommunity's bodies — see adapters/llm/enricher.ts,
// LlmEnricher — alongside `enrichChunk` from Phase 1).
export interface Enricher {
  enrichChunk(content: string, tenantID: string): Promise<ChunkEnrichment>; // Layer 1
  extractPropositions(content: string, tenantID: string): Promise<ExtractedProposition[]>; // Layer 2
  summarizeCluster(chunks: string[], tenantID: string): Promise<string>; // Layer 3
  extractEntities(content: string, tenantID: string): Promise<EntityExtraction>; // Layer 4
  summarizeCommunity(memberSummaries: string[], tenantID: string): Promise<string>; // Layer 4 (community summary)
}

// Query arm — consumed by search/ only, never by indexing/ (spec-modules.md's
// per-consumer port split). Implemented by the same single implementation
// class as Enricher (adapters/llm/enricher.ts); reproduced as its own
// interface, not folded into Enricher, so each consumer depends on exactly
// the narrow port it needs (architecture rule 14; red flag: "one shared
// facade/interface accumulating methods for unrelated consumers").
/** Hard cap on paraphrase rewrites one HyDE call may return (plan-workstream-6.md D1/D4).
 * Single source for the adapter clamp and search/'s config validation. */
export const MAX_QUERY_REWRITES = 3;

export interface QueryRewriter {
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A4) — `opts.infer` gates whether the SAME prompt/call also
  // asks the model to emit `inferredContext` (query-context inference,
  // consumed only by search/app's planning stage): `search/`'s own
  // SEARCH_INFER_CONTEXT flag decides whether to pass it, never
  // enrichment/'s adapter (architecture rule 13 — this is a search/-side
  // consumption decision, not an enrichment/-side one). Omitted/false ⇒
  // today's plain HyDE-only prompt and result, byte-for-byte unchanged
  // behavior for every caller that doesn't opt in.
  //
  // plan-workstream-6.md Phase 5 — `opts.expand` (1..MAX_QUERY_REWRITES, clamped
  // by the adapter) widens the SAME call to also return up to N paraphrase
  // `rewrites`. Omitted/0 ⇒ today's prompt and result, byte-for-byte.
  hypotheticalAnswer(
    question: string,
    tenantID: string,
    opts?: { infer?: boolean; expand?: number },
  ): Promise<HypotheticalAnswerResult>; // Layer 5 (query-time)
}

// Synthesis arm — consumed by wiki/ only, freeze #6 (spec-wiki.md "Page
// synthesis"; canonical register: docs/plans/plan-seams.md seam N,
// RESOLVED). Third per-consumer port beside Enricher/QueryRewriter on the
// SAME single enrichment/ implementation class (architecture rule 14: one
// narrow port per real consumer relationship, never folded into either
// existing interface just because one class backs all three). wiki/ reaches
// the LLM only through this port and never depends on llm-provider/
// (ChatModel) directly — this is what keeps ChatModel's frozen-#1 consumer
// set "enrichment (only)" even after wiki/ ships.
export interface PageSynthesizer {
  synthesizePage(input: PageSynthesisInput, tenantID: string): Promise<string>; // CommonMark + GFM prose
}

// Judgment arm — consumed by reconciliation/ only (spec-reconciliation.md
// design decision 3, "a fourth enrichment/ arm, ConflictJudge"). Fourth
// per-consumer port beside Enricher/QueryRewriter/PageSynthesizer on the SAME
// single enrichment/ implementation class (architecture rule 14: one narrow
// port per real consumer relationship, never folded into an existing
// interface just because one class backs all four).
//
// ConflictJudgeFact is intentionally enrichment/'s OWN type, structurally
// similar to (but NOT imported from) indexing/'s FactWithContent —
// tools/module-graph.json fixes enrichment/'s only outward edge as
// llm-provider/, so enrichment/ must not gain a dependency on indexing/ just
// to reuse its shape. reconciliation/app (the only real caller) maps
// indexing/'s FactWithContent into this shape before calling judgeConflict;
// TypeScript's structural typing makes that a no-op at the call site as long
// as the field names/shapes line up with what's declared here.
export interface ConflictJudgeFact {
  id: string;
  content: string;
  context: {
    scopes: string[];
    assertedAt: string;
    epistemicStatus: string;
    trustTier: 1 | 2 | 3;
    sensitivity: string;
  };
}

// The judgment call's output shape (spec-reconciliation.md design decision
// 3). `reasoning` is always required (audit trail, per the schema's
// fact_conflicts.reasoning NOT NULL column); the disposition-specific fields
// are populated only for the matching disposition — reconciliation/app
// validates this shape before acting on it (never trusts the LLM output as
// already-safe to write), which is exactly what
// adapters/llm/conflict-judge.ts's parseConflictJudgeResponse enforces as the
// first line of that defense.
export interface ConflictJudgment {
  disposition: "supersede" | "split_scope" | "unresolved";
  supersedingId?: string; // disposition: 'supersede'
  scopeNarrowing?: { factId: string; newScopes: string[] }[]; // disposition: 'split_scope'
  reasoning: string; // always populated — audit trail
}

export interface ConflictJudge {
  judgeConflict(req: {
    tenantId: string;
    factA: ConflictJudgeFact;
    factB: ConflictJudgeFact;
  }): Promise<ConflictJudgment>;
}

// Answer-synthesis arm — consumed by search/app only (docs/plans/
// plan-complete-wiki.md's SynthesizeAnswer use case, backing the wiki's
// opt-in "Ask" feature). Fifth per-consumer port beside Enricher/
// QueryRewriter/PageSynthesizer/ConflictJudge on the SAME single enrichment/
// implementation class (architecture rule 14: one narrow port per real
// consumer relationship, never folded into an existing interface just
// because one class backs all five). Implemented by `LlmEnricher`
// (adapters/llm/enricher.ts) and consumed by search/app's `SynthesizeAnswer`,
// wired at the composition root in apps/server/src/main.ts.
export interface AnswerSynthesizer {
  synthesizeAnswer(input: AnswerSynthesisInput, tenantID: string): Promise<AnswerSynthesisResult>;
}
