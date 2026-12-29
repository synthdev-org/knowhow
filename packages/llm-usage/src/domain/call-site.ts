// Freeze-#1 contract (docs/plans/plan-phase-1.md "2. llm-usage/"; canonical
// register: docs/plans/plan-seams.md, seam E). Owned here per architecture
// rule 3 — `llm-provider/`'s `InstrumentedChatModel` and `enrichment/`'s
// single implementation both consume this closed union; neither defines its
// own copy or a parallel free-form string (spec-llm-observability.md "Open
// decisions").
//
// A closed union of literals (see the type below for the current set) so a typo can never create an
// unqueryable bucket in `llm_usage_log.call_site`. Set by the enrichment
// implementation itself when it calls `ChatModel.generateJSON`, never by
// enrichment's own callers (they supply only `tenantID`) — the fixed
// method<->callSite map lives in spec-llm-observability.md / plan-seams.md
// seam C:
//   enrichChunk        -> layer1_prefix_fusion
//   extractPropositions -> layer2_propositions
//   summarizeCluster    -> layer3_raptor_summary
//   extractEntities     -> layer4_entity_extraction
//   summarizeCommunity  -> layer4_community_summary
//   hypotheticalAnswer  -> layer5_hyde
//   synthesizePage      -> wiki_page_synthesis
//   judgeConflict       -> reconciliation_conflict_judgment
//
// `wiki_page_synthesis` and `reconciliation_conflict_judgment` were added
// after the original freeze (spec-wiki.md accepted, then
// spec-reconciliation.md decided per its "Required amendments to other
// specs" #6) — each new arm gets one new literal, additive-only, never a
// narrowing/renaming of an existing one. `search_answer_synthesis`
// (docs/plans/plan-complete-wiki.md Phase 1/2 — enrichment/'s
// AnswerSynthesizer arm, consumed by search/app's SynthesizeAnswer use
// case) is the same additive-only treatment. `conventions_naming` and
// `conventions_discovery` (docs/plans/plan-codebase-conventions.md Phase 2,
// reserved here so the ledger/dashboard accept them; the enrichment/ arm that
// sets them lands in Phase 3) are the newest.
export type CallSite =
  | "layer1_prefix_fusion"
  | "layer2_propositions"
  | "layer3_raptor_summary"
  | "layer4_entity_extraction"
  | "layer4_community_summary"
  | "layer5_hyde"
  | "wiki_page_synthesis"
  | "reconciliation_conflict_judgment" // enrichment's ConflictJudge arm — spec-reconciliation.md
  | "search_answer_synthesis" // enrichment's AnswerSynthesizer arm — docs/plans/plan-complete-wiki.md
  | "conventions_naming" // enrichment's ConventionAnalyst arm (Phase 3) — docs/specs/spec-codebase-conventions.md
  | "conventions_discovery"
  | "observations_grouping" // Phase 5 observations job (spec-shared-memory.md): grouping step
  | "observations_belief" // same job: belief-writing step
  | "memory_reflect"; // enrichment's AnswerSynthesizer arm, purpose "reflect" — docs/plans/plan-memory-reflect.md

/** Value-level mirror of `CallSite`, exported so consumers that need to
 * enumerate/validate the closed union (e.g. accounts/adapters/http's
 * request-shape checks) don't hand-copy their own literal array — a
 * duplicate copy has no compiler-enforced way to stay in sync when a new
 * call site is added here (code-review finding). Keep in the same order and
 * membership as the `CallSite` type above. */
export const CALL_SITES: readonly CallSite[] = [
  "layer1_prefix_fusion",
  "layer2_propositions",
  "layer3_raptor_summary",
  "layer4_entity_extraction",
  "layer4_community_summary",
  "layer5_hyde",
  "wiki_page_synthesis",
  "reconciliation_conflict_judgment",
  "search_answer_synthesis",
  "conventions_naming",
  "conventions_discovery",
  "observations_grouping",
  "observations_belief",
  "memory_reflect",
];
