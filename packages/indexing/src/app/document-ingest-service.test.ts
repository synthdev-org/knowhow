// Unit tests for DocumentIngestService — the single DocumentIngest
// implementation wiring the four use cases behind the frozen port. Thin
// delegation tests only (the use cases' own behavior is covered by their own
// suites); asserts each DocumentIngest method reaches the real underlying
// use-case machinery (a faked DocumentStore/Enricher/Embedder/TenantResolver
// at the boundary, real Chunker).

import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { DefaultChunker } from "../domain/chunking/default-chunker.js";
import type { ContextDefaults, DocumentRef, DocumentWrite, IndexDocumentInput, IndexDocumentResult, StoredDocument } from "../domain/dtos.js";
import { DocumentNotFound } from "../domain/errors.js";
import { resolveEffectivePolicy, sourcePolicyDefault } from "../domain/container-indexing-policy.js";
import type { ContainerIndexingPolicyResolver, DocumentStore, GraphStore, Tokenizer } from "../domain/ports.js";
import { DocumentIngestService } from "./document-ingest-service.js";

const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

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

function fakeGraphStore(): GraphStore {
  return {
    upsertEntities: vi.fn(async () => {}),
    detectCommunities: vi.fn(async () => []),
    traverse: vi.fn(async () => []),
  };
}

function fakeTenantResolver(): TenantResolver {
  return { resolve: vi.fn(async (): Promise<TenantResolution> => ({ ok: true, dbTarget: null })) };
}

// Always resolves to today's always-on default — this suite tests
// delegation, not Layer 2/4 gating (that's ingest-pipeline.test.ts's job).
function fakePolicyResolver(): ContainerIndexingPolicyResolver {
  return { resolve: vi.fn(async (req) => resolveEffectivePolicy({ tenant: { layer2Enabled: true, layer4Enabled: true }, sourceDefault: sourcePolicyDefault(req.source, req.language) })) };
}

function fakeDocumentStore(opts: { refs?: DocumentRef[]; stored?: StoredDocument | null } = {}): DocumentStore {
  return {
    writeDocument: vi.fn(async (_tenantID: string, doc: DocumentWrite): Promise<IndexDocumentResult & { rowVersion: string }> => ({
      documentId: "doc-1",
      chunksIndexed: doc.chunks.length,
      rowVersion: "row-1",
    })),
    deleteDocument: vi.fn(async () => {}),
    listDocumentRefs: vi.fn(async () => opts.refs ?? []),
    getStoredDocument: vi.fn(async () => opts.stored ?? null),
  } as unknown as DocumentStore;
}

const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 1, sensitivity: "public" };

function makeService(documentStore: DocumentStore) {
  return new DocumentIngestService({
    chunker: new DefaultChunker(wordCountTokenizer),
    enricher: fakeEnricher({ summary: "s", intent: "i", questions: ["q?"] }),
    embedder: fakeEmbedder(),
    tenantResolver: fakeTenantResolver(),
    documentStore,
    graphStore: fakeGraphStore(),
    containerIndexingPolicyResolver: fakePolicyResolver(),
  });
}

describe("DocumentIngestService", () => {
  it("indexDocument delegates to the IndexDocument use case and returns its result", async () => {
    const documentStore = fakeDocumentStore();
    const service = makeService(documentStore);
    const input: IndexDocumentInput = {
      tenantId: "tenant-1",
      source: "confluence",
      sourceID: "page-1",
      sourceUrl: null,
      title: null,
      content: "some content",
      format: "plaintext",
      assertedAt: "2024-01-01T00:00:00Z",
      metadata: {},
      contextDefaults: CONTEXT_DEFAULTS,
    };

    const result = await service.indexDocument(input);

    expect(documentStore.writeDocument).toHaveBeenCalledTimes(1);
    expect(result.chunksIndexed).toBeGreaterThan(0);
  });

  it("deleteDocument delegates to the DeleteDocument use case", async () => {
    const documentStore = fakeDocumentStore();
    const service = makeService(documentStore);

    await service.deleteDocument("tenant-1", "confluence", "page-1");

    expect(documentStore.deleteDocument).toHaveBeenCalledWith("tenant-1", "confluence", "page-1");
  });

  it("listDocumentRefs delegates to the ListDocumentRefs use case", async () => {
    const refs: DocumentRef[] = [{ sourceID: "page-1" }];
    const documentStore = fakeDocumentStore({ refs });
    const service = makeService(documentStore);

    const result = await service.listDocumentRefs("tenant-1", "confluence");

    expect(result).toEqual(refs);
  });

  it("reindexDocument delegates to the ReindexDocument use case and throws DocumentNotFound on absent", async () => {
    const documentStore = fakeDocumentStore({ stored: null });
    const service = makeService(documentStore);

    await expect(service.reindexDocument("tenant-1", "confluence", "page-1")).rejects.toBeInstanceOf(DocumentNotFound);
  });
});
