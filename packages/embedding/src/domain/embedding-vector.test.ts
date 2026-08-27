import { describe, expect, it } from "vitest";

import { assertValidEmbeddingVector, EmbeddingDimensionMismatchError } from "./embedding-vector.js";

describe("assertValidEmbeddingVector", () => {
  it("does not throw for a vector matching the declared dimensions", () => {
    expect(() => assertValidEmbeddingVector([0.1, -0.2, 0.3], 3)).not.toThrow();
  });

  it("throws EmbeddingDimensionMismatchError when the vector is shorter than declared", () => {
    expect(() => assertValidEmbeddingVector([0.1, 0.2], 3)).toThrow(EmbeddingDimensionMismatchError);
  });

  it("throws EmbeddingDimensionMismatchError when the vector is longer than declared", () => {
    expect(() => assertValidEmbeddingVector([0.1, 0.2, 0.3, 0.4], 3)).toThrow(
      EmbeddingDimensionMismatchError,
    );
  });

  it("reports expected and actual dimensions on the thrown error", () => {
    try {
      assertValidEmbeddingVector([0.1, 0.2], 3);
      expect.unreachable("expected assertValidEmbeddingVector to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(EmbeddingDimensionMismatchError);
      expect((error as EmbeddingDimensionMismatchError).expected).toBe(3);
      expect((error as EmbeddingDimensionMismatchError).actual).toBe(2);
    }
  });

  it("throws a TypeError when the vector contains a non-finite value", () => {
    expect(() => assertValidEmbeddingVector([0.1, Number.NaN, 0.3], 3)).toThrow(TypeError);
    expect(() => assertValidEmbeddingVector([0.1, Number.POSITIVE_INFINITY, 0.3], 3)).toThrow(
      TypeError,
    );
  });
});
