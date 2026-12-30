// `indexing_llm_skipped_total{layer,reason}` (docs/plans/plan-container-indexing-policy.md
// Phase 2): one count per LLM layer skipped for a document by container indexing policy.
// reason=policy is the admin's choice working; reason=fail_closed means the policy store was
// unreadable and documents are being under-enriched — a sustained non-zero rate is an alert.
import type { LlmSkippedEvent } from "@knowhow/indexing";

interface MeterLike {
  createCounter(name: string, options: { description: string }): { add(value: number, attributes: Record<string, string>): void };
}

export function createLlmSkippedRecorder(meter: MeterLike): (e: LlmSkippedEvent) => void {
  const skipped = meter.createCounter("indexing_llm_skipped_total", {
    description:
      "LLM layers skipped per document by container indexing policy (layer|reason=policy|fail_closed); sustained fail_closed means the policy store is unreadable — docs/plans/plan-container-indexing-policy.md",
  });
  // plan-project-onboarding.md Phase 4: which policy tier switched the LLM off (container|project|tenant|source), one
  // count per skipped layer like the counter above; only for deliberate skips, never fail_closed.
  const byTier = meter.createCounter("indexing_llm_skipped_by_policy_total", {
    description: "LLM layers skipped per document by policy, by the tier that decided (tier=container|project|tenant|source)",
  });
  return (e) => {
    skipped.add(1, { layer: e.layer, reason: e.reason });
    if (e.reason === "policy") byTier.add(1, { tier: e.tier });
  };
}

/** `wiki_page_synthesis_restricted_total`: a spike with no policy change points at a missing container-policy stamp. */
export function createWikiRestrictedRecorder(meter: { createCounter(name: string, options: { description: string }): { add(value: number): void } }): () => void {
  const restricted = meter.createCounter("wiki_page_synthesis_restricted_total", {
    description: "Wiki pages degraded to the restricted-sources notice because every retrieved source is policy-flagged or unstamped.",
  });
  return () => {
    restricted.add(1);
  };
}
