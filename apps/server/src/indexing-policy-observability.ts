// `indexing_llm_skipped_total{layer,reason}` (docs/plans/plan-container-indexing-policy.md
// Phase 2): one count per LLM layer skipped for a document by container indexing policy.
// reason=policy is the admin's choice working; reason=fail_closed means the policy store was
// unreadable and documents are being under-enriched — a sustained non-zero rate is an alert.
import type { LlmSkippedLayer } from "@knowhow/indexing";

interface MeterLike {
  createCounter(name: string, options: { description: string }): { add(value: number, attributes: Record<string, string>): void };
}

export function createLlmSkippedRecorder(meter: MeterLike): (e: { layer: LlmSkippedLayer; reason: "policy" | "fail_closed" }) => void {
  const skipped = meter.createCounter("indexing_llm_skipped_total", {
    description:
      "LLM layers skipped per document by container indexing policy (layer|reason=policy|fail_closed); sustained fail_closed means the policy store is unreadable — docs/plans/plan-container-indexing-policy.md",
  });
  return (e) => skipped.add(1, { layer: e.layer, reason: e.reason });
}

/** `wiki_page_synthesis_restricted_total`: a spike with no policy change points at a missing container-policy stamp. */
export function createWikiRestrictedRecorder(meter: { createCounter(name: string, options: { description: string }): { add(value: number): void } }): () => void {
  const restricted = meter.createCounter("wiki_page_synthesis_restricted_total", {
    description: "Wiki pages degraded to the restricted-sources notice because every retrieved source is policy-flagged or unstamped.",
  });
  return () => restricted.add(1);
}
