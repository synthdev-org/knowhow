// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches llm-provider/ only
// through these names, never by deep-importing a file under domain/ or
// chat-model/ (the adapters directory for this module — named after the
// one concrete adapter family it holds, per spec-indexing.md's and
// spec-llm-observability.md's architecture-position trees, which both show
// this literal path; `adapters/` itself is left empty/unused for this
// module).
//
// `RawChatModel`/`RawCompletion` are exported so the composition root can
// type the provider adapter it selects and pass it into
// `InstrumentedChatModel` — but `RawChatModel` is an INTERNAL seam
// (spec-llm-observability.md "Why a third, lower-level interface"):
// `enrichment/` must never import it. `enrichment/` depends only on
// `ChatModel`, whose SOLE implementer is `InstrumentedChatModel` — the
// composition root always wraps a raw adapter in it before wiring anything
// into `enrichment/`, never wiring a raw adapter directly.

export type { ChatModel } from "./domain/chat-model.js";
export type { RawChatModel, RawCompletion } from "./domain/raw-chat-model.js";

// Re-exported (not redeclared) — canonical owner is llm-usage/domain
// (plan-seams.md register). Copying this shape and "fixing" its casing is
// exactly the mistake plan-phase-1.md's seam-issue 6 already had to correct
// once.
export type { LlmCallContext, CallSite } from "@knowhow/llm-usage";

export {
  LmStudioChatModel,
  LmStudioTimeoutError,
  DEFAULT_LM_STUDIO_TIMEOUT_MS,
  type LmStudioConfig,
  type FetchLike,
} from "./chat-model/lm-studio.js";
export { BedrockChatModel, type BedrockConfig, type BedrockRuntimeClientLike } from "./chat-model/bedrock.js";
export { VertexChatModel, type VertexConfig, type VertexGenerativeModelLike } from "./chat-model/vertex.js";
export {
  FeihoaChatModel,
  FeihoaQueueTimeoutError,
  FeihoaRequestTimeoutError,
  DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS,
  DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS,
  type FeihoaConfig,
} from "./chat-model/feihoa.js";
export {
  InstrumentedChatModel,
  type InstrumentedChatModelOptions,
} from "./chat-model/instrumented.js";
