import { describe, expect, it } from "vitest";

import type { DocumentWrite, EntityExtractionWrite } from "../domain/dtos.js";
import { stampBlockReason } from "./ingest-pipeline.js";

const chunkWith = (propositions: Array<{ supersedesRef?: string }>) =>
  ({ propositions: propositions.map((p) => ({ id: "p", content: "c", ...p })) }) as unknown as DocumentWrite["chunks"][number];

const NONE: EntityExtractionWrite = { entities: [], relationships: [] };
const WITH_ENTITY: EntityExtractionWrite = { entities: [{ type: "concept", name: "x" }], relationships: [] } as EntityExtractionWrite;

describe("stampBlockReason", () => {
  it("is null for a complete, ref-free, graph-free ingest", () => {
    expect(stampBlockReason({ chunks: [chunkWith([{}])] }, NONE, false)).toBeNull();
  });

  it("reports degraded", () => {
    expect(stampBlockReason({ chunks: [] }, NONE, true)).toBe("degraded");
  });

  it("reports supersession_pending for a proposition supersedesRef", () => {
    expect(stampBlockReason({ chunks: [chunkWith([{ supersedesRef: "old" }])] }, NONE, false)).toBe("supersession_pending");
  });

  it("reports supersession_pending for a relationship supersedesRef", () => {
    const e = { entities: [], relationships: [{ supersedesRef: "old" }] } as unknown as EntityExtractionWrite;
    expect(stampBlockReason({ chunks: [] }, e, false)).toBe("supersession_pending");
  });

  it("reports graph_pending when an entity needs the post-commit graph write", () => {
    expect(stampBlockReason({ chunks: [] }, WITH_ENTITY, false)).toBe("graph_pending");
  });

  it("applies precedence degraded > supersession_pending > graph_pending", () => {
    const e = { entities: [{ type: "concept", name: "x" }], relationships: [] } as EntityExtractionWrite;
    const refChunks = [chunkWith([{ supersedesRef: "old" }])];
    expect(stampBlockReason({ chunks: refChunks }, e, true)).toBe("degraded");
    expect(stampBlockReason({ chunks: refChunks }, e, false)).toBe("supersession_pending");
  });
});
