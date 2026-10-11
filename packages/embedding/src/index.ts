export type { Embedder } from "./domain/embedder.js";
export {
  assertValidEmbeddingVector,
  EmbeddingDimensionMismatchError,
} from "./domain/embedding-vector.js";
export { normalizeEmbeddingInput, EmptyEmbeddingInputError } from "./domain/normalize-text.js";
export {
  evaluateEmbeddingInputFit,
  FALLBACK_EMBEDDING_WINDOW_TOKENS,
  resolveEmbeddingWindowTokens,
  type EmbeddingInputTruncationEvent,
} from "./domain/embedding-input-window.js";
export {
  XenovaEmbedder,
  XenovaTokenCounter,
  DEFAULT_EMBEDDING_MODEL,
  type XenovaEmbedderOptions,
} from "./adapters/xenova-embedder.js";

