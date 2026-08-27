import { NOT_FOUND } from "@knowhow/search";
import { describe, expect, it } from "vitest";

import { isChunkDetail, isDocumentDetail, isNotFound, isPropositionDetail } from "./detail-types.js";

describe("detail-types discriminators", () => {
  it("recognizes NotFound", () => {
    expect(isNotFound(NOT_FOUND)).toBe(true);
    expect(isDocumentDetail(NOT_FOUND)).toBe(false);
    expect(isChunkDetail(NOT_FOUND)).toBe(false);
    expect(isPropositionDetail(NOT_FOUND)).toBe(false);
  });

  it("recognizes each detail variant by its ref.type discriminant", () => {
    const doc = {
      ref: { type: "document" as const, id: "d1" },
      title: null,
      source: "s",
      sourceURL: null,
      content: "c",
      updatedAt: "now",
      conflictFlag: null,
    };
    const chunk = {
      ref: { type: "chunk" as const, id: "c1" },
      documentRef: { type: "document" as const, id: "d1" },
      content: "c",
      factContext: null,
      summary: null,
      conflictFlag: null,
    };
    const prop = {
      ref: { type: "proposition" as const, id: "p1" },
      chunkRef: { type: "chunk" as const, id: "c1" },
      documentRef: { type: "document" as const, id: "d1" },
      content: "c",
      factContext: null,
      conflictFlag: null,
    };

    expect(isDocumentDetail(doc)).toBe(true);
    expect(isChunkDetail(chunk)).toBe(true);
    expect(isPropositionDetail(prop)).toBe(true);
    expect(isDocumentDetail(chunk)).toBe(false);
    expect(isChunkDetail(doc)).toBe(false);
  });
});
