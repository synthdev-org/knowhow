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

export type LlmProviderSelector = "lm-studio" | "bedrock" | "vertex" | "feihoa";

/** Claude Sonnet-class default (spec-indexing.md "Open decisions" — a
 * default, not a final pick; re-pinning to a newer Sonnet-class model is a
 * config change gated on the per-provider contract test, never a code
 * change). Referenced from `packages/llm-provider/src/chat-model/bedrock.ts`'s
 * `BedrockConfig.modelId` doc comment. */
const DEFAULT_BEDROCK_MODEL_ID = "anthropic.claude-3-5-sonnet-20241022-v2:0";

// Feihoa (docs/plans/plan-feihoa-indexing-provider.md Phase 4; ADR 0008).
// Unlike lmStudio's baseUrl/model (left unset here, defaulted at the
// composition-root call site — see `selectRawChatModel`), feihoa's baseUrl
// default is applied HERE, at load time, because `FEIHOA_BASE_URL` also
// needs an `https://`-only validation against its *resolved* (post-default)
// value (plan "Assumptions" — an operator-supplied outbound endpoint, not a
// net-guards/-style SSRF concern). `FEIHOA_MODEL` gets the same load-time
// default treatment for consistency with baseUrl. `maxQueueWaitMs`/
// `requestTimeoutMs` stay unset-when-unset, matching lmStudio.timeoutMs's
// convention exactly — `FeihoaChatModel` itself applies
// `DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS`/`DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS`.
const DEFAULT_FEIHOA_BASE_URL = "https://api.feihoa.com/v1";
const DEFAULT_FEIHOA_MODEL = "Qwen3.8-27B-Uncensored";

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
    /** `LLM_MAX_CONCURRENCY` — see `LmStudioChatModel`; unset means 1. */
    maxConcurrency?: number;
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
  feihoa: {
    /** `FEIHOA_API_KEY`. Never defaulted — `selectRawChatModel` fails loudly
     * when unset, same discipline as bedrock/vertex's required fields. */
    apiKey?: string;
    /** `FEIHOA_BASE_URL` — defaulted to `DEFAULT_FEIHOA_BASE_URL` and
     * validated `https://`-only AT LOAD TIME (see the module-level comment
     * above for why this diverges from lmStudio's defer-to-call-site
     * convention). */
    baseUrl: string;
    /** `FEIHOA_MODEL` — defaulted to `DEFAULT_FEIHOA_MODEL` at load time. */
    model: string;
    /** `FEIHOA_MAX_QUEUE_WAIT_MS` — see `FeihoaChatModel`'s own
     * `DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS` for the applied fallback when
     * unset. */
    maxQueueWaitMs?: number;
    /** `FEIHOA_REQUEST_TIMEOUT_MS` — see `FeihoaChatModel`'s own
     * `DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS` for the applied fallback when
     * unset. */
    requestTimeoutMs?: number;
    /** `FEIHOA_CHUNK_GAP_TIMEOUT_MS` — see `FeihoaChatModel`'s own
     * `DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS` for the applied fallback when
     * unset. */
    chunkGapTimeoutMs?: number;
    /** `FEIHOA_MAX_CONCURRENCY` — see `FeihoaChatModel`; unset means 1. */
    maxConcurrency?: number;
  };
}

export function loadLlmProviderConfig(): LlmProviderConfig {
  const feihoaBaseUrl = process.env.FEIHOA_BASE_URL ?? DEFAULT_FEIHOA_BASE_URL;
  if (!feihoaBaseUrl.startsWith("https://")) {
    throw new Error(`FEIHOA_BASE_URL must start with "https://", got "${feihoaBaseUrl}"`);
  }

  return {
    provider: process.env.LLM_PROVIDER as LlmProviderSelector | undefined,
    endpoint: process.env.LLM_PROVIDER_ENDPOINT,
    lmStudio: {
      baseUrl: process.env.LLM_BASE_URL,
      model: process.env.LLM_MODEL,
      timeoutMs: parseOptionalPositiveInteger("LLM_REQUEST_TIMEOUT_MS", process.env.LLM_REQUEST_TIMEOUT_MS),
      maxConcurrency: parseOptionalPositiveInteger("LLM_MAX_CONCURRENCY", process.env.LLM_MAX_CONCURRENCY),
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
    feihoa: {
      apiKey: process.env.FEIHOA_API_KEY,
      baseUrl: feihoaBaseUrl,
      model: process.env.FEIHOA_MODEL ?? DEFAULT_FEIHOA_MODEL,
      maxQueueWaitMs: parseOptionalPositiveInteger("FEIHOA_MAX_QUEUE_WAIT_MS", process.env.FEIHOA_MAX_QUEUE_WAIT_MS),
      requestTimeoutMs: parseOptionalPositiveInteger("FEIHOA_REQUEST_TIMEOUT_MS", process.env.FEIHOA_REQUEST_TIMEOUT_MS),
      chunkGapTimeoutMs: parseOptionalPositiveInteger(
        "FEIHOA_CHUNK_GAP_TIMEOUT_MS",
        process.env.FEIHOA_CHUNK_GAP_TIMEOUT_MS,
      ),
      maxConcurrency: parseOptionalPositiveInteger("FEIHOA_MAX_CONCURRENCY", process.env.FEIHOA_MAX_CONCURRENCY),
    },
  };
}
