// Shared by IndexDocument/ReindexDocument: resolve the container indexing policy
// and FAIL CLOSED (plan-container-indexing-policy.md "Fail-closed rule") — the
// opposite of the old enrichment-layer-config fallback, which failed open.

import { withTimeout } from "@knowhow/timeouts";

import { applySourceLlmOverride, LLM_FORBIDDEN_SOURCE_LIST, sourcePolicyDefault, type EffectiveIndexingPolicy } from "../domain/container-indexing-policy.js";
import type { ContainerIndexingPolicyResolver } from "../domain/ports.js";

/** Safety bound for the policy read on the ingest path; a slow store must fail closed, not stall ingest. */
export const POLICY_RESOLVE_TIMEOUT_MS = 5000;

/**
 * Every LLM path off. `layer4Requested` keeps the SOURCE default (review pass 3 #4): the AST
 * static entity path makes zero LLM calls, so a resolver blip must not degrade stored data for
 * code documents; for a non-code document `shouldExtractEntities` ignores it (no codeAnalysis).
 */
export function failClosedPolicy(source: string, language: string | null): EffectiveIndexingPolicy {
  const requested = sourcePolicyDefault(source, language);
  return {
    llmEnrichment: false,
    layer2Enabled: false,
    layer4Enabled: false,
    layer2Requested: requested.layer2Enabled,
    layer4Requested: requested.layer4Enabled,
    resolvedFrom: { llmEnrichment: "source-default", layer2Enabled: "source-default", layer4Enabled: "source-default" },
  };
}

export async function resolveIndexingPolicy(
  resolver: ContainerIndexingPolicyResolver,
  req: { tenantId: string; source: string; containerKey?: string; language: string | null; documentId: string },
  /** `indexing_enrichment_blocked_total{source}`: counted here, at the caller of the override, never inside it. */
  onEnrichmentBlocked?: (source: string) => void,
): Promise<{ policy: EffectiveIndexingPolicy; unresolved: boolean }> {
  try {
    const resolved = await withTimeout(
      resolver.resolve({ tenantId: req.tenantId, source: req.source, containerKey: req.containerKey, language: req.language }),
      POLICY_RESOLVE_TIMEOUT_MS,
      "indexing policy resolve",
    );
    if (LLM_FORBIDDEN_SOURCE_LIST.includes(req.source) && (resolved.llmEnrichment || resolved.layer2Enabled || resolved.layer4Enabled)) onEnrichmentBlocked?.(req.source);
    return { policy: applySourceLlmOverride(req.source, resolved), unresolved: false };
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("indexing: policy unresolved, failing closed", {
      tenantId: req.tenantId,
      source: req.source,
      containerKey: req.containerKey ?? null,
      documentId: req.documentId,
      error: error instanceof Error ? { name: error.name, message: error.message } : { name: "UnknownError", message: String(error) },
    });
    return { policy: failClosedPolicy(req.source, req.language), unresolved: true };
  }
}

/** Per-document decision log: counts and keys only, never content. */
export function logPolicyDecision(
  tenantId: string,
  source: string,
  containerKey: string | undefined,
  policy: EffectiveIndexingPolicy,
  unresolved: boolean,
): void {
  // eslint-disable-next-line no-console
  console.log("indexing: resolved indexing policy", {
    tenantId,
    source,
    containerKey: containerKey ?? null,
    llmEnrichment: policy.llmEnrichment,
    layer2Enabled: policy.layer2Enabled,
    layer4Enabled: policy.layer4Enabled,
    resolvedFrom: unresolved ? "fail_closed" : policy.resolvedFrom,
  });
}
