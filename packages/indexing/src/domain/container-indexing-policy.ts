// Pure domain module (architecture rule 2 — no I/O). The resolution contract
// of docs/plans/plan-container-indexing-policy.md: for each field the first
// defined value wins — container override > project policy (Piece 2, always
// absent today) > tenant default > source default. Extends, never forks,
// enrichment-layer-defaults.ts's `defaultEnrichmentLayerConfig`.

import { defaultEnrichmentLayerConfig } from "./enrichment-layer-defaults.js";

/** One layer of the contract; `undefined` field = inherit from the next layer. */
export interface PolicyLayer {
  llmEnrichment?: boolean;
  layer2Enabled?: boolean;
  layer4Enabled?: boolean;
}

export type PolicyLayerName = "container" | "project" | "tenant" | "source-default";

export interface EffectiveIndexingPolicy {
  /** Master switch: off => Layers 1, 2 and the Layer 4 LLM path never run. */
  llmEnrichment: boolean;
  /** Already gated: `llmEnrichment && <resolved layer2>`. */
  layer2Enabled: boolean;
  /** Already gated: `llmEnrichment && <resolved layer4>`. */
  layer4Enabled: boolean;
  /** Raw resolved layer 2 setting BEFORE the master gate: whether Layer 2 would have run were the master switch on (skip accounting, review pass 4 #3). */
  layer2Requested: boolean;
  /** Raw resolved layer 4 setting BEFORE the master gate. The AST static entity path makes no LLM call, so it keys off this, not `layer4Enabled`. */
  layer4Requested: boolean;
  /** Which layer supplied each raw (pre-gating) field, for decision logs. */
  resolvedFrom: { llmEnrichment: PolicyLayerName; layer2Enabled: PolicyLayerName; layer4Enabled: PolicyLayerName };
}

/**
 * Sources whose documents are derived text and must NEVER be LLM-enriched, whatever any container, project or tenant layer
 * says (docs/plans/plan-codebase-conventions.md A4, spec-codebase-conventions.md D16): re-enriching a generated profile would
 * feed it into RAPTOR and reconciliation. `agent-notes` (spec-agent-notes.md D2) is member-written text that must never reach an LLM; `agent-beliefs` (spec-shared-memory.md P5-D1) is LLM-derived from notes and must never be re-enriched. A layer-ranked default alone loses to a tenant default of true, hence the hard override.
 */
const LLM_FORBIDDEN_SOURCES: ReadonlySet<string> = new Set(["conventions", "agent-notes", "agent-beliefs"]);

/** For SQL that must never flip a forbidden source's stored `llm_enrichment` stamp ON (RAPTOR/graph read that stamp). */
export const LLM_FORBIDDEN_SOURCE_LIST: readonly string[] = [...LLM_FORBIDDEN_SOURCES];

/** The lowest layer: today's behaviour (LLM on) plus the per-source Layer 2/4 table. */
export function sourcePolicyDefault(source: string, language?: string | null): Required<PolicyLayer> {
  if (LLM_FORBIDDEN_SOURCES.has(source)) return { llmEnrichment: false, layer2Enabled: false, layer4Enabled: false };
  return { llmEnrichment: true, ...defaultEnrichmentLayerConfig(source, language) };
}

/** The hard override: applied AFTER layer resolution, so no layer (nor a custom resolver) can turn the LLM on for a forbidden source. */
export function applySourceLlmOverride(source: string, policy: EffectiveIndexingPolicy): EffectiveIndexingPolicy {
  if (!LLM_FORBIDDEN_SOURCES.has(source)) return policy;
  return {
    llmEnrichment: false,
    layer2Enabled: false,
    layer4Enabled: false,
    layer2Requested: false,
    layer4Requested: false,
    resolvedFrom: { llmEnrichment: "source-default", layer2Enabled: "source-default", layer4Enabled: "source-default" },
  };
}

export function resolveEffectivePolicy(layers: {
  container?: PolicyLayer;
  project?: PolicyLayer;
  tenant?: PolicyLayer;
  sourceDefault: Required<PolicyLayer>;
}): EffectiveIndexingPolicy {
  const ordered: [PolicyLayerName, PolicyLayer | undefined][] = [
    ["container", layers.container],
    ["project", layers.project],
    ["tenant", layers.tenant],
    ["source-default", layers.sourceDefault],
  ];

  const pick = (field: keyof PolicyLayer): [boolean, PolicyLayerName] => {
    // D15 narrow-only: when a project owns the container its override may only turn a field OFF; an "on" falls through
    // to the project > tenant > source chain, so a stale container row can never re-enable what the project disabled.
    if (layers.project !== undefined && layers.container?.[field] === true) {
      return pickFrom(ordered.slice(1), field);
    }
    return pickFrom(ordered, field);
  };

  const pickFrom = (list: [PolicyLayerName, PolicyLayer | undefined][], field: keyof PolicyLayer): [boolean, PolicyLayerName] => {
    for (const [name, layer] of list) {
      const value = layer?.[field];
      if (value !== undefined) {
        return [value, name];
      }
    }
    // Unreachable: sourceDefault is Required<>. Fail closed regardless.
    return [false, "source-default"];
  };

  const [llm, llmFrom] = pick("llmEnrichment");
  const [l2, l2From] = pick("layer2Enabled");
  const [l4, l4From] = pick("layer4Enabled");

  return {
    llmEnrichment: llm,
    layer2Enabled: llm && l2,
    layer4Enabled: llm && l4,
    layer2Requested: l2,
    layer4Requested: l4,
    resolvedFrom: { llmEnrichment: llmFrom, layer2Enabled: l2From, layer4Enabled: l4From },
  };
}

/** Review pass 2 (#5): per-tenant cap on container_indexing_policy rows (DoS bound), enforced atomically by the store's set(). */
export const MAX_POLICIES_PER_TENANT = 1000;

/**
 * Thrown by `ContainerIndexingPolicyAdmin.set` when creating a NEW policy would exceed the cap.
 * Carries a stable `code` so accounts/app maps it to its ValidationError by duck-typing
 * (accounts only type-imports indexing/).
 */
export class ContainerPolicyLimitError extends Error {
  readonly code = "CONTAINER_POLICY_LIMIT";
  constructor(readonly limit: number) {
    super(`at most ${limit} container policies per tenant`);
    this.name = "ContainerPolicyLimitError";
  }
}

/**
 * The ONE container-key normalisation (A10, review pass 4 #8): trimmed, blank = no container.
 * Used by the document mapper (storage), the policy resolver and the ingest fingerprint so all three
 * agree on what "the same container" means.
 */
export function normalizeContainerKey(containerKey: string | null | undefined): string | undefined {
  const key = containerKey?.trim();
  return key ? key : undefined;
}
