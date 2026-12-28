// Unit tests for document-mapper.ts (mapInputToDocument / mapStoredDocumentToDomain)
// — the round-trip that lets ReindexDocument recompute fact-context without a
// connector fetch (see this file's judgment-call note).

import { describe, expect, it } from "vitest";

import type { ContextDefaults, IndexDocumentInput, StoredDocument } from "../domain/dtos.js";
import { mapInputToDocument, mapStoredDocumentToDomain, MissingReindexMetadataError } from "./document-mapper.js";

const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

function makeInput(overrides: Partial<IndexDocumentInput> = {}): IndexDocumentInput {
  return {
    tenantId: "tenant-1",
    source: "confluence",
    sourceID: "page-1",
    sourceUrl: "https://example.com/page-1",
    title: "Page One",
    content: "some content",
    format: "markdown",
    assertedAt: "2024-03-01T00:00:00Z",
    metadata: { space: "ENG" },
    contextDefaults: CONTEXT_DEFAULTS,
    ...overrides,
  };
}

describe("mapInputToDocument", () => {
  it("maps every IndexDocumentInput field onto Document verbatim", () => {
    const document = mapInputToDocument(makeInput(), "2024-03-01T00:00:00Z");

    expect(document.tenantId).toBe("tenant-1");
    expect(document.source).toBe("confluence");
    expect(document.sourceID).toBe("page-1");
    expect(document.sourceUrl).toBe("https://example.com/page-1");
    expect(document.title).toBe("Page One");
    expect(document.content).toBe("some content");
    expect(document.format).toBe("markdown");
    expect(document.assertedAt).toBe("2024-03-01T00:00:00Z");
  });

  it("carries expiresAt onto the Document, and omits it when absent so a reindex keeps the stored expiry", () => {
    expect(mapInputToDocument(makeInput({ expiresAt: "2026-02-01T00:00:00.000Z" }), "2024-03-01T00:00:00Z").expiresAt).toBe("2026-02-01T00:00:00.000Z");
    expect(mapInputToDocument(makeInput(), "2024-03-01T00:00:00Z")).not.toHaveProperty("expiresAt");
  });

  it("carries the trimmed containerKey onto the Document, and omits it when absent or blank", () => {
    expect(mapInputToDocument(makeInput({ containerKey: "  chaptered " }), "2024-03-01T00:00:00Z").containerKey).toBe("chaptered");
    expect(mapInputToDocument(makeInput(), "2024-03-01T00:00:00Z")).not.toHaveProperty("containerKey");
    expect(mapInputToDocument(makeInput({ containerKey: "   " }), "2024-03-01T00:00:00Z")).not.toHaveProperty("containerKey");
  });

  it("preserves the connector's own metadata alongside the reserved reindex fields", () => {
    const document = mapInputToDocument(makeInput({ metadata: { space: "ENG", labels: ["x"] } }), "2024-03-01T00:00:00Z");

    expect(document.metadata.space).toBe("ENG");
    expect(document.metadata.labels).toEqual(["x"]);
    expect(document.metadata.format).toBe("markdown");
  });
});

describe("mapInputToDocument -> mapStoredDocumentToDomain round-trip", () => {
  it("recovers format, contextDefaults, and assertedAt from a document's persisted metadata", () => {
    const document = mapInputToDocument(makeInput(), "2024-03-01T00:00:00Z");
    const stored: StoredDocument = {
      content: document.content,
      title: document.title,
      sourceUrl: document.sourceUrl,
      metadata: document.metadata,
    };

    const { document: reconstructed, contextDefaults } = mapStoredDocumentToDomain(
      "tenant-1",
      "confluence",
      "page-1",
      stored,
    );

    expect(reconstructed.format).toBe("markdown");
    expect(reconstructed.assertedAt).toBe("2024-03-01T00:00:00Z");
    expect(reconstructed.content).toBe("some content");
    expect(contextDefaults).toEqual(CONTEXT_DEFAULTS);
  });

  it("throws MissingReindexMetadataError when stored metadata lacks the reserved reindex fields", () => {
    const stored: StoredDocument = {
      content: "some content",
      title: null,
      sourceUrl: null,
      metadata: { space: "ENG" }, // never went through mapInputToDocument
    };

    expect(() => mapStoredDocumentToDomain("tenant-1", "confluence", "page-1", stored)).toThrow(
      MissingReindexMetadataError,
    );
  });

  it("throws MissingReindexMetadataError when format is present but the reserved reindex-defaults key is missing", () => {
    const stored: StoredDocument = {
      content: "some content",
      title: null,
      sourceUrl: null,
      // `format` present (as mapInputToDocument would set it) but the reserved
      // reindex-defaults key is absent — e.g. metadata written by a future
      // convention that dropped it.
      metadata: { space: "ENG", format: "markdown" },
    };

    expect(() => mapStoredDocumentToDomain("tenant-1", "confluence", "page-1", stored)).toThrow(
      MissingReindexMetadataError,
    );
  });

  it("throws MissingReindexMetadataError when the reserved reindex-defaults key is present but format is missing", () => {
    const stored: StoredDocument = {
      content: "some content",
      title: null,
      sourceUrl: null,
      // Reserved reindex-defaults key present but `format` absent — e.g.
      // pre-convention data written before `format` was persisted.
      metadata: {
        space: "ENG",
        __knowhowIndexingReindexDefaults: { contextDefaults: CONTEXT_DEFAULTS, assertedAt: "2024-03-01T00:00:00Z" },
      },
    };

    expect(() => mapStoredDocumentToDomain("tenant-1", "confluence", "page-1", stored)).toThrow(
      MissingReindexMetadataError,
    );
  });
});
