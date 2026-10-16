// Unit tests for ReindexDocument (plan-phase-2.md "ReindexDocument:
// recompute-from-stored-content path + DocumentNotFound on absent").

import type { CodeFileAnalysis, CodeParser } from "@knowhow/code-analysis";
import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { DefaultChunker } from "../domain/chunking/default-chunker.js";
import type {
  DocumentWrite,
  EntityExtractionWrite,
  IndexDocumentInput,
  IndexDocumentResult,
  StoredDocument,
} from "../domain/dtos.js";
import { DocumentNotFound } from "../domain/errors.js";
import type { DocumentStore, EnrichmentLayerConfigResolver, GraphStore, Tokenizer } from "../domain/ports.js";
import { mapInputToDocument } from "./document-mapper.js";
import { ReindexDocument } from "./reindex-document.js";

const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

function fakeTenantResolver(resolution: TenantResolution = { ok: true, dbTarget: null }): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeEnricher(enrichment: ChunkEnrichment): Enricher {
  return {
    enrichChunk: vi.fn(async () => enrichment),
    extractPropositions: vi.fn(),
    summarizeCluster: vi.fn(),
    extractEntities: vi.fn(async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] })),
    summarizeCommunity: vi.fn(),
  } as unknown as Enricher;
}

function fakeEmbedder() {
  return { embed: vi.fn(async () => [0.1, 0.2]), dimensions: 2, model: "fake-embedder-v1" };
}

// Always resolves to today's always-on default unless overridden.
function fakeEnrichmentLayerConfigResolver(
  result: { layer2Enabled: boolean; layer4Enabled: boolean } = { layer2Enabled: true, layer4Enabled: true },
): EnrichmentLayerConfigResolver {
  return { resolve: vi.fn(async () => result) };
}

function fakeGraphStore() {
  const upsertCalls: Array<{ entities: EntityExtractionWrite; documentId: string }> = [];
  return {
    upsertCalls,
    upsertEntities: vi.fn(async (entities: EntityExtractionWrite, documentId: string) => {
      upsertCalls.push({ entities, documentId });
    }),
    detectCommunities: vi.fn(async () => []),
    traverse: vi.fn(async () => []),
  } satisfies GraphStore & { upsertCalls: Array<{ entities: EntityExtractionWrite; documentId: string }> };
}

function fakeDocumentStore(stored: StoredDocument | null) {
  const writes: Array<{ tenantID: string; doc: DocumentWrite }> = [];
  return {
    writes,
    writeDocument: vi.fn(async (tenantID: string, doc: DocumentWrite): Promise<IndexDocumentResult> => {
      writes.push({ tenantID, doc });
      return { documentId: "doc-1", chunksIndexed: doc.chunks.length };
    }),
    deleteDocument: vi.fn(async () => {}),
    listDocumentRefs: vi.fn(async () => []),
    getStoredDocument: vi.fn(async () => stored),
    getSummariesByIds: vi.fn(async () => []),
    // Not exercised by this suite (docs/plans/plan-code-ast-analysis.md
    // Phase 4 — DocumentStore-widening prerequisite); a minimal stub is
    // legitimate per that phase's own brief.
    listCodeContainerFiles: vi.fn(async () => []),
    listCodeContainers: vi.fn(async () => []),
    // Not exercised by this suite (docs/plans/plan-extend-graph.md Phase 6 —
    // DocumentStore-widening prerequisite); a minimal stub is legitimate per
    // that phase's own brief, same convention as the two stubs above.
    getCodeLanguageDistribution: vi.fn(async () => []),
    // Not exercised by this suite (docs/plans/plan-workstream-d.md Phase 1/2 —
    // DocumentStore-widening prerequisite, Decision 16); a minimal stub is
    // legitimate per that phase's own brief, same convention as the stubs above.
    listCodeContainerManifestFiles: vi.fn(async () => []),
  } satisfies DocumentStore & { writes: Array<{ tenantID: string; doc: DocumentWrite }> };
}

function makeChunker() {
  return new DefaultChunker(wordCountTokenizer, {
    plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
  });
}

function baseInput(overrides: Partial<IndexDocumentInput> = {}): IndexDocumentInput {
  return {
    tenantId: "tenant-1",
    source: "confluence",
    sourceID: "page-1",
    sourceUrl: "https://example.com/page-1",
    title: "Page One",
    content: "original stored content",
    format: "plaintext",
    assertedAt: "2024-03-01T00:00:00Z",
    metadata: { space: "ENG" },
    contextDefaults: { scopes: ["team:x"], trustTier: 2, sensitivity: "internal" },
    ...overrides,
  };
}

describe("ReindexDocument", () => {
  it("throws DocumentNotFound when no document is currently indexed for the key", async () => {
    const documentStore = fakeDocumentStore(null);
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher: fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    await expect(useCase.execute("tenant-1", "confluence", "absent-page")).rejects.toBeInstanceOf(DocumentNotFound);
    expect(documentStore.writeDocument).not.toHaveBeenCalled();
  });

  it("throws and never fetches the stored document when the tenant is unusable", async () => {
    const documentStore = fakeDocumentStore(null);
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher: fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver({ ok: false, reason: "suspended" }),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    await expect(useCase.execute("tenant-1", "confluence", "page-1")).rejects.toThrow(/suspended/);
    expect(documentStore.getStoredDocument).not.toHaveBeenCalled();
  });

  it("recomputes chunks/embeddings/fact-context from the already-stored content using the originally-ingested contextDefaults/assertedAt/format", async () => {
    // Build the stored document exactly the way IndexDocument would have
    // persisted it, so the reserved reindex-metadata round-trips correctly.
    const originalInput = baseInput({
      content: "original stored content",
      format: "plaintext",
      assertedAt: "2019-01-01T00:00:00Z",
      contextDefaults: { scopes: ["team:x"], trustTier: 3, sensitivity: "confidential" },
    });
    const document = mapInputToDocument(originalInput, originalInput.assertedAt);
    const stored: StoredDocument = {
      content: document.content,
      title: document.title,
      sourceUrl: document.sourceUrl,
      metadata: document.metadata,
    };

    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const documentStore = fakeDocumentStore(stored);
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    const result = await useCase.execute("tenant-1", "confluence", "page-1");

    expect(documentStore.getStoredDocument).toHaveBeenCalledWith("tenant-1", "confluence", "page-1");
    expect(documentStore.writeDocument).toHaveBeenCalledTimes(1);
    const { doc } = documentStore.writes[0]!;
    expect(doc.content).toBe("original stored content");
    expect(doc.chunks.length).toBeGreaterThan(0);
    expect(doc.chunks[0]?.factContext).toEqual({
      scopes: ["team:x"],
      scopeSource: "inherited",
      assertedAt: "2019-01-01T00:00:00Z",
      trustTier: 3,
      sensitivity: "confidential",
      epistemicStatus: "stated",
      components: [],
    });
    expect(result.chunksIndexed).toBe(doc.chunks.length);
  });

  it("never stamps an ingest fingerprint on a reindex write (plan-workstream-7 D7: writes NULL, clearing any stamp)", async () => {
    const originalInput = baseInput();
    const document = mapInputToDocument(originalInput, originalInput.assertedAt);
    const documentStore = fakeDocumentStore({
      content: document.content,
      title: document.title,
      sourceUrl: document.sourceUrl,
      metadata: document.metadata,
    });
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher: fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    await useCase.execute("tenant-1", "confluence", "page-1");

    // Absent field == NULL column write (a fingerprinted writer sets it; a missing one clears it).
    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
  });

  it("degrades gracefully (raw content, empty prefix metadata) when enrichChunk fails during reindex too", async () => {
    const originalInput = baseInput();
    const document = mapInputToDocument(originalInput, originalInput.assertedAt);
    const stored: StoredDocument = {
      content: document.content,
      title: document.title,
      sourceUrl: document.sourceUrl,
      metadata: document.metadata,
    };

    const failingEnricher = {
      enrichChunk: vi.fn(async () => {
        throw new Error("llm unavailable");
      }),
      extractPropositions: vi.fn(),
      summarizeCluster: vi.fn(),
      extractEntities: vi.fn(async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] })),
      summarizeCommunity: vi.fn(),
    } as unknown as Enricher;

    const documentStore = fakeDocumentStore(stored);
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher: failingEnricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    const result = await useCase.execute("tenant-1", "confluence", "page-1");

    const { doc } = documentStore.writes[0]!;
    expect(doc.chunks[0]?.metadata).toEqual({});
    expect(result.chunksIndexed).toBe(doc.chunks.length);
  });
});

// Layer 4 — GraphRAG entity/relationship extraction (plan-phase-5.md
// "Layer 4 — GraphRAG"; this stage's task brief "indexing/'s WRITE PATH
// ONLY").
describe("ReindexDocument — Layer 4 (entities/relationships)", () => {
  function storedFor(input: IndexDocumentInput): StoredDocument {
    const document = mapInputToDocument(input, input.assertedAt);
    return { content: document.content, title: document.title, sourceUrl: document.sourceUrl, metadata: document.metadata };
  }

  it("calls graphStore.upsertEntities with the recomputed extraction AFTER documentStore.writeDocument resolves", async () => {
    const originalInput = baseInput();
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "concept", name: "reindexed-entity" }],
      relationships: [],
    });
    const documentStore = fakeDocumentStore(storedFor(originalInput));
    const graphStore = fakeGraphStore();
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    await useCase.execute("tenant-1", "confluence", "page-1");

    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
    expect(graphStore.upsertCalls[0]!.entities.entities).toEqual([{ type: "concept", name: "reindexed-entity" }]);
    expect(graphStore.upsertCalls[0]!.documentId).toBe("doc-1");
  });

  it("skips graphStore.upsertEntities when the recomputed content extracts nothing", async () => {
    const originalInput = baseInput();
    const documentStore = fakeDocumentStore(storedFor(originalInput));
    const graphStore = fakeGraphStore();
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher: fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    await useCase.execute("tenant-1", "confluence", "page-1");

    expect(graphStore.upsertEntities).not.toHaveBeenCalled();
  });

  it("multi-document-reference-safe: re-ingesting document A with content that no longer mentions a shared entity never removes it (document B's reference stays intact)", async () => {
    // Same stateful-fake technique as index-document.test.ts's own
    // multi-document test — upsertEntities only ADDS/MERGES, so there is
    // structurally no way for re-ingesting document A to remove an entity
    // document B still references (see this stage's report / this class's
    // own doc comment in reindex-document.ts for the full reasoning: the
    // frozen GraphStore port has no delete method at all, and neither
    // entities nor links carry per-document provenance to safely act on
    // even if one existed).
    const entityKeys = new Set<string>();
    const graphStore = fakeGraphStore();
    graphStore.upsertEntities.mockImplementation(async (entities: EntityExtractionWrite) => {
      for (const entity of entities.entities) {
        entityKeys.add(`${entity.type}::${entity.name}`);
      }
    });

    // "Document B" contributes the shared entity via a plain upsertEntities
    // call (standing in for IndexDocument having already indexed it).
    await graphStore.upsertEntities(
      { entities: [{ type: "concept", name: "shared-entity" }], relationships: [] },
      "doc-b",
    );
    expect([...entityKeys]).toEqual(["concept::shared-entity"]);

    // Document A originally also mentioned the shared entity...
    const originalInput = baseInput({ content: "mentions shared-entity and doc-a-only-entity" });
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      // ...but this RE-ingestion's freshly-extracted content no longer does —
      // only its own, now-different entity.
      entities: [{ type: "concept", name: "doc-a-new-entity" }],
      relationships: [],
    });
    const documentStore = fakeDocumentStore(storedFor(originalInput));
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    await useCase.execute("tenant-1", "confluence", "page-1");

    // Document A's re-ingestion contributed its own new entity AND left
    // "shared-entity" (document B's reference) completely untouched — never
    // deleted, because nothing in this path ever calls anything but
    // upsertEntities.
    expect([...entityKeys].sort()).toEqual(["concept::doc-a-new-entity", "concept::shared-entity"]);
  });
});

// Enrichment-layer-config gating (docs/plans/plan-improve-code-indexing.md
// Phase 5). The try/catch degrade logic is independently duplicated in
// ReindexDocument (not shared with IndexDocument) — this describe block is
// the equivalent coverage for that class.
describe("ReindexDocument — enrichment layer config gating", () => {
  function storedFor(input: IndexDocumentInput): StoredDocument {
    const document = mapInputToDocument(input, input.assertedAt);
    return { content: document.content, title: document.title, sourceUrl: document.sourceUrl, metadata: document.metadata };
  }

  it("skips extractEntities and graphStore.upsertEntities entirely when layer4Enabled is false", async () => {
    const originalInput = baseInput();
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const documentStore = fakeDocumentStore(storedFor(originalInput));
    const graphStore = fakeGraphStore();
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver({ layer2Enabled: true, layer4Enabled: false }),
    });

    await useCase.execute("tenant-1", "confluence", "page-1");

    expect(enricher.extractEntities).not.toHaveBeenCalled();
    expect(graphStore.upsertEntities).not.toHaveBeenCalled();
  });

  it("degrades to defaultEnrichmentLayerConfig(document.source) and still indexes when resolve() throws, logging the failure", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const originalInput = baseInput();
      const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
      const documentStore = fakeDocumentStore(storedFor(originalInput));
      const resolverError = new Error("db unreachable");
      const useCase = new ReindexDocument({
        chunker: makeChunker(),
        enricher,
        embedder: fakeEmbedder(),
        tenantResolver: fakeTenantResolver(),
        documentStore,
        graphStore: fakeGraphStore(),
        enrichmentLayerConfigResolver: {
          resolve: vi.fn(async () => {
            throw resolverError;
          }),
        },
      });

      // source "confluence" -> defaultEnrichmentLayerConfig falls back to
      // { layer2Enabled: true, layer4Enabled: true }.
      const result = await useCase.execute("tenant-1", "confluence", "page-1");

      expect(result.chunksIndexed).toBeGreaterThan(0);
      expect(documentStore.writeDocument).toHaveBeenCalledTimes(1);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "indexing: resolveEnrichmentLayerConfig failed, falling back to source-type default",
        expect.objectContaining({
          tenantId: "tenant-1",
          source: "confluence",
          error: expect.objectContaining({ message: "db unreachable" }),
        }),
      );
      expect(consoleLogSpy).toHaveBeenCalledWith(
        "indexing: resolved enrichment layer config",
        expect.objectContaining({ source: "confluence", layer2Enabled: true, layer4Enabled: true }),
      );

      expect(enricher.extractPropositions).toHaveBeenCalled();
      expect(enricher.extractEntities).toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it("regression: a code document with an explicit layer2Enabled/layer4Enabled: true override still calls both layers exactly as today", async () => {
    const originalInput = baseInput({ source: "code" });
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "symbol", name: "handler" }],
      relationships: [],
    });
    const documentStore = fakeDocumentStore(storedFor(originalInput));
    const graphStore = fakeGraphStore();
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver({ layer2Enabled: true, layer4Enabled: true }),
    });

    await useCase.execute("tenant-1", "code", "page-1");

    expect(enricher.extractPropositions).toHaveBeenCalled();
    expect(enricher.extractEntities).toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });

  it("regression: a non-code source is behaviorally unaffected (defaultEnrichmentLayerConfig keeps both layers on)", async () => {
    const originalInput = baseInput({ source: "slack" });
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "concept", name: "roadmap" }],
      relationships: [],
    });
    const documentStore = fakeDocumentStore(storedFor(originalInput));
    const graphStore = fakeGraphStore();
    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      // Standing in for the real resolver with no override row saved.
      enrichmentLayerConfigResolver: {
        resolve: vi.fn(async (_tenantId: string, source: string) =>
          source === "code" ? { layer2Enabled: false, layer4Enabled: false } : { layer2Enabled: true, layer4Enabled: true },
        ),
      },
    });

    await useCase.execute("tenant-1", "slack", "page-1");

    expect(enricher.extractPropositions).toHaveBeenCalled();
    expect(enricher.extractEntities).toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });
});

// docs/plans/plan-code-ast-analysis.md Phase 3 — the SAME three edits as
// index-document.ts's own identical block (index-document.test.ts): every
// port faked, no real Postgres. Proves ReindexDocument's own independent
// codeAnalysis computation actually wires through, not just IndexDocument's.
describe("ReindexDocument — code-analysis (docs/plans/plan-code-ast-analysis.md Phase 3)", () => {
  function storedFor(input: IndexDocumentInput): StoredDocument {
    const document = mapInputToDocument(input, input.assertedAt);
    return { content: document.content, title: document.title, sourceUrl: document.sourceUrl, metadata: document.metadata };
  }

  const CODE_ANALYSIS: CodeFileAnalysis = {
    units: [
      {
        content: "function foo() {}",
        symbol: { kind: "function", name: "foo", qualifiedName: "acme/repo:main:src/a.ts#foo", localCalls: [] },
      },
    ],
    imports: [],
  };

  function fakeCodeParser(opts: { supports?: boolean; parseFile?: CodeFileAnalysis | null } = {}): CodeParser {
    return {
      supports: vi.fn(() => opts.supports ?? true),
      parseFile: vi.fn(() => (opts.parseFile === undefined ? CODE_ANALYSIS : opts.parseFile)),
    };
  }

  function codeInput(overrides: Partial<IndexDocumentInput> = {}): IndexDocumentInput {
    return baseInput({
      source: "code",
      format: "code",
      content: "function foo() {}",
      metadata: { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" },
      ...overrides,
    });
  }

  it("calls codeParser.parseFile exactly once, and NEVER calls enricher.extractEntities, when the stored document's language is supported and it parses successfully", async () => {
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const codeParser = fakeCodeParser();
    const documentStore = fakeDocumentStore(storedFor(codeInput()));
    const graphStore = fakeGraphStore();

    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver({ layer2Enabled: false, layer4Enabled: true }),
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute("tenant-1", "code", "page-1");

    expect(codeParser.parseFile).toHaveBeenCalledTimes(1);
    expect(enricher.extractEntities).not.toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
    const write = documentStore.writes[0]!.doc;
    expect(write.chunks.map((c) => c.content)).toEqual(["function foo() {}"]);
  });

  it("falls back to enricher.extractEntities when codeParser.parseFile returns null (parse failure)", async () => {
    const enricher = fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const codeParser = fakeCodeParser({ parseFile: null });
    const documentStore = fakeDocumentStore(storedFor(codeInput()));

    const useCase = new ReindexDocument({
      chunker: makeChunker(),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver({ layer2Enabled: false, layer4Enabled: true }),
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute("tenant-1", "code", "page-1");

    expect(codeParser.parseFile).toHaveBeenCalledTimes(1);
    expect(enricher.extractEntities).toHaveBeenCalled();
  });
});
