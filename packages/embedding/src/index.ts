export type { Embedder } from "./domain/embedder.js";
export {
  assertValidEmbeddingVector,
  EmbeddingDimensionMismatchError,
} from "./domain/embedding-vector.js";
export { normalizeEmbeddingInput, EmptyEmbeddingInputError } from "./domain/normalize-text.js";
export { XenovaEmbedder, XenovaTokenCounter, DEFAULT_EMBEDDING_MODEL } from "./adapters/xenova-embedder.js";

