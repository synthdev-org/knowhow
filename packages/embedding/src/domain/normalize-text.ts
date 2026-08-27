/**
 * Thrown when `Embedder.embed` is called with text that normalizes to
 * nothing. Embedding an empty string is a caller bug — an empty chunk or
 * query should never reach this port — not a value the underlying model
 * should silently be asked to handle (it would return a degenerate vector for
 * "" with no useful failure signal).
 */
export class EmptyEmbeddingInputError extends Error {
  constructor() {
    super("cannot embed empty or whitespace-only text");
    this.name = "EmptyEmbeddingInputError";
  }
}

/**
 * Trims `text` and rejects empty/whitespace-only input. Pure pre-processing
 * shared by every `Embedder` adapter before it touches the underlying model
 * (`rule-testing.md`: "any pre/post-processing logic against the port shape,
 * deterministic fakes" — this function is exactly that, unit-tested directly
 * against plain strings).
 */
export function normalizeEmbeddingInput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new EmptyEmbeddingInputError();
  }
  return trimmed;
}
