// Config namespace: LLM_PROVIDER_* (docs/plans/plan-phase-0.md §D3;
// architecture rule 13 — reads only its own module's env vars), including the
// `LLM_PROVIDER` selector var that picks which `RawChatModel` adapter backs
// `enrichment/`'s `Enricher` (spec-indexing.md's two-port LLM provider
// abstraction; spec-llm-observability.md's `RawChatModel` seam).
//
// Phase 1 (docs/plans/plan-phase-1.md "3. llm-provider/"): now that
// `packages/llm-provider/`'s lm-studio/bedrock/vertex adapters exist, this
// loader surfaces each adapter's own per-backend vars grouped under its own
// key — LLM_BASE_URL/LLM_MODEL (lm-studio), BEDROCK_REGION/BEDROCK_MODEL_ID
// (bedrock), VERTEX_PROJECT_ID/VERTEX_LOCATION/VERTEX_MODEL_ID (vertex) —
// alongside the pre-existing `provider`/`endpoint` fields (kept, not
// renamed, per this repo's convention of not renaming fields other tests
// already consume).
//
// `LLM_REQUEST_TIMEOUT_MS` (lm-studio only, see session-log.md's "no
// client-side request timeout" finding): threaded through the same
// `lmStudio` sub-block as `LLM_BASE_URL`/`LLM_MODEL`, not a new top-level
// key — it's a per-backend knob for `LmStudioChatModel`'s own
// `AbortController` timeout, the same shape as this file's other
// per-adapter vars.

import { parseOptionalPositiveInteger } from "./parse-number.js";

export type LlmProviderSelector = "lm-studio" | "bedrock" | "vertex";

/** Claude Sonnet-class default (spec-indexing.md "Open decisions" — a
 * default, not a final pick; re-pinning to a newer Sonnet-class model is a
 * config change gated on the per-provider contract test, never a code
 * change). Referenced from `packages/llm-provider/src/chat-model/bedrock.ts`'s
 * `BedrockConfig.modelId` doc comment. */
const DEFAULT_BEDROCK_MODEL_ID = "anthropic.claude-3-5-sonnet-20241022-v2:0";

export interface LlmProviderConfig {
  provider?: LlmProviderSelector;
  /** Legacy generic endpoint placeholder from Phase 0 — superseded by
   * `lmStudio.baseUrl` for the lm-studio adapter, kept for compatibility. */
  endpoint?: string;
  lmStudio: {
    baseUrl?: string;
    model?: string;
    /** `LLM_REQUEST_TIMEOUT_MS` — see `LmStudioChatModel`'s own
     * `DEFAULT_LM_STUDIO_TIMEOUT_MS` for the applied fallback when unset. */
    timeoutMs?: number;
  };
  bedrock: {
    region?: string;
    modelId?: string;
  };
  vertex: {
    projectId?: string;
    location?: string;
    modelId?: string;
  };
}

export function loadLlmProviderConfig(): LlmProviderConfig {
  return {
    provider: process.env.LLM_PROVIDER as LlmProviderSelector | undefined,
    endpoint: process.env.LLM_PROVIDER_ENDPOINT,
    lmStudio: {
      baseUrl: process.env.LLM_BASE_URL,
      model: process.env.LLM_MODEL,
      timeoutMs: parseOptionalPositiveInteger("LLM_REQUEST_TIMEOUT_MS", process.env.LLM_REQUEST_TIMEOUT_MS),
    },
    bedrock: {
      region: process.env.BEDROCK_REGION,
      modelId: process.env.BEDROCK_MODEL_ID ?? DEFAULT_BEDROCK_MODEL_ID,
    },
    vertex: {
      projectId: process.env.VERTEX_PROJECT_ID,
      location: process.env.VERTEX_LOCATION,
      modelId: process.env.VERTEX_MODEL_ID,
    },
  };
}
