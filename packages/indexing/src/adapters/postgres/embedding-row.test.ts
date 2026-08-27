// Unit coverage for embedding-row.ts's three exports (rule-testing rule 1).
// Fakes the PgConnection port per rule-testing rule 4 rather than mocking
// anything this module owns.

import { describe, expect, it } from "vitest";

import type { PgConnection } from "./pg-pool.js";
import { insertEmbeddingRow, parseVectorLiteral, pgVectorLiteral } from "./embedding-row.js";

describe("pgVectorLiteral", () => {
  it("formats a multi-element array as a bracketed comma-separated literal", () => {
    expect(pgVectorLiteral([0.1, 0.2, 0.3])).toBe("[0.1,0.2,0.3]");
  });

  it("formats a single-element array without a trailing comma", () => {
    expect(pgVectorLiteral([1])).toBe("[1]");
  });

  it("formats an empty array as an empty bracket pair", () => {
    expect(pgVectorLiteral([])).toBe("[]");
  });
});

describe("parseVectorLiteral", () => {
  it("parses a multi-element bracketed literal back into number[]", () => {
    expect(parseVectorLiteral("[0.1,0.2,0.3]")).toEqual([0.1, 0.2, 0.3]);
  });

  it("parses a single-element bracketed literal", () => {
    expect(parseVectorLiteral("[1]")).toEqual([1]);
  });

  it("parses an empty bracket pair as an empty array, not [0]", () => {
    expect(parseVectorLiteral("[]")).toEqual([]);
  });

  it("round-trips every value through pgVectorLiteral, including the empty array", () => {
    const cases: number[][] = [[], [1], [0.1, 0.2, 0.3], [-1.5, 0, 2.75]];
    for (const value of cases) {
      expect(parseVectorLiteral(pgVectorLiteral(value))).toEqual(value);
    }
  });
});

function fakePgConnection(): { connection: PgConnection; calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const connection: PgConnection = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] as never[] };
    },
  };
  return { connection, calls };
}

describe("insertEmbeddingRow", () => {
  it("inserts one embeddings row with the vector formatted as a bracketed literal", async () => {
    const { connection, calls } = fakePgConnection();

    await insertEmbeddingRow(connection, "tenant-1", "chunk", "chunk-1", [0.1, 0.2, 0.3], "test-model");

    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(
      /INSERT INTO embeddings \(tenant_id, source_type, source_id, embedding, model\)\s+VALUES \(\$1, \$2, \$3, \$4, \$5\)/,
    );
    expect(calls[0].params).toEqual(["tenant-1", "chunk", "chunk-1", "[0.1,0.2,0.3]", "test-model"]);
  });

  it("formats an empty embedding as the empty bracket literal", async () => {
    const { connection, calls } = fakePgConnection();

    await insertEmbeddingRow(connection, "tenant-1", "summary", "summary-1", [], "test-model");

    expect(calls[0].params).toEqual(["tenant-1", "summary", "summary-1", "[]", "test-model"]);
  });

  it("passes each of the four EmbeddingSourceType values through unchanged", async () => {
    const { connection, calls } = fakePgConnection();

    await insertEmbeddingRow(connection, "tenant-1", "proposition", "prop-1", [1], "m");
    await insertEmbeddingRow(connection, "tenant-1", "community", "comm-1", [2], "m");

    expect(calls[0].params?.[1]).toBe("proposition");
    expect(calls[1].params?.[1]).toBe("community");
  });
});
