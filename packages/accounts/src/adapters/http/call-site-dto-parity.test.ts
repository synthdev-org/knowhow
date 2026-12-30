// `CallSiteDto` is hand-copied from llm-usage/'s `CallSite` (contract.ts's header); this keeps the copy from drifting
// (docs/plans/plan-codebase-conventions.md Phase 2). The `Record` makes the compiler reject a missing or extra literal.
import { CALL_SITES } from "@knowhow/llm-usage";
import { describe, expect, it } from "vitest";

import type { CallSiteDto } from "./contract.js";

const DTO_LITERALS: Record<CallSiteDto, true> = {
  layer1_prefix_fusion: true,
  layer2_propositions: true,
  layer3_raptor_summary: true,
  layer4_entity_extraction: true,
  layer4_community_summary: true,
  layer5_hyde: true,
  wiki_page_synthesis: true,
  reconciliation_conflict_judgment: true,
  search_answer_synthesis: true,
  conventions_naming: true,
  conventions_discovery: true,
  observations_grouping: true,
  observations_belief: true,
  memory_reflect: true,
};

describe("CallSiteDto parity", () => {
  it("lists exactly llm-usage's CALL_SITES", () => {
    expect(Object.keys(DTO_LITERALS).sort()).toEqual([...CALL_SITES].sort());
  });
});
