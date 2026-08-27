/**
 * Thrown when a vector returned by an `Embedder`'s underlying model does not
 * match that same instance's own declared `dimensions`. A defensive
 * post-processing check: a silent model/config mismatch (e.g. `EMBEDDING_MODEL`
 * pointed at a different checkpoint than the one the code was written for)
 * must surface immediately at the port boundary, not corrupt a downstream
 * schema-fixed `vector(384)` column (`spec-indexing.md` "Embedding model").
 */
export class EmbeddingDimensionMismatchError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`embedding vector has ${actual} dimensions, expected ${expected} — model/config mismatch`);
    this.name = "EmbeddingDimensionMismatchError";
  }
}

/**
 * Validates that `vector` is exactly `dimensions` long and every element is a
 * finite number. Pure — no I/O, no dependency on any concrete `Embedder` — so
 * it is unit-tested directly against plain arrays (`rule-testing.md`: "any
 * pre/post-processing logic against the port shape, deterministic fakes").
 *
 * Every `Embedder` adapter calls this on its own output before returning it.
 */
export function assertValidEmbeddingVector(vector: number[], dimensions: number): void {
  if (vector.length !== dimensions) {
    throw new EmbeddingDimensionMismatchError(dimensions, vector.length);
  }
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      throw new TypeError(`embedding vector contains a non-finite value: ${value}`);
    }
  }
}
