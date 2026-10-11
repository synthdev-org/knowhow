// Unit tests for IndexDocument (plan-phase-2.md "Use-case orchestration for
// all four" testing requirement). Real Chunker (DefaultChunker) + fake
// Tokenizer (rule-testing rule 4 — Chunker is a type indexing owns outright,
// not faked); faked Embedder/Enricher/TenantResolver/DocumentStore at their
// port boundaries.

import type { CodeFileAnalysis, CodeParser } from "@knowhow/code-analysis";
import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import { DefaultChunker } from "../domain/chunking/default-chunker.js";
import type {
  ContextDefaults,
  DocumentWrite,
  EntityExtractionWrite,
  IndexDocumentInput,
  IndexDocumentResult,
} from "../domain/dtos.js";
import type { DocumentStore, EnrichmentLayerConfigResolver, GraphStore, Tokenizer } from "../domain/ports.js";
import { IndexDocument } from "./index-document.js";

const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

function fakeTenantResolver(resolution: TenantResolution = { ok: true, dbTarget: null }): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

// Always resolves to today's always-on default — the dedicated "Layer 2/4
// gating" and "resolver failure" tests below construct their own resolver
// fakes with different behavior.
function fakeEnrichmentLayerConfigResolver(
  result: { layer2Enabled: boolean; layer4Enabled: boolean } = { layer2Enabled: true, layer4Enabled: true },
): EnrichmentLayerConfigResolver {
  return { resolve: vi.fn(async () => result) };
}

function fakeEmbedder(vector: number[] = [0.1, 0.2, 0.3]) {
  return {
    embed: vi.fn(async (_text: string) => vector),
    dimensions: vector.length,
    model: "fake-embedder-v1",
  };
}

function succeedingEnricher(enrichment: ChunkEnrichment): Enricher {
  return {
    enrichChunk: vi.fn(async () => enrichment),
    extractPropositions: vi.fn(),
    summarizeCluster: vi.fn(),
    extractEntities: vi.fn(async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] })),
    summarizeCommunity: vi.fn(),
  } as unknown as Enricher;
}

function failingEnricher(): Enricher {
  return {
    enrichChunk: vi.fn(async () => {
      throw new Error("llm unavailable");
    }),
    extractPropositions: vi.fn(),
    summarizeCluster: vi.fn(),
    extractEntities: vi.fn(async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] })),
    summarizeCommunity: vi.fn(),
  } as unknown as Enricher;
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

function fakeDocumentStore(result: IndexDocumentResult = { documentId: "doc-1", chunksIndexed: 0 }) {
  const writes: Array<{ tenantID: string; doc: DocumentWrite }> = [];
  return {
    writes,
    writeDocument: vi.fn(async (tenantID: string, doc: DocumentWrite) => {
      writes.push({ tenantID, doc });
      return { ...result, chunksIndexed: doc.chunks.length };
    }),
    deleteDocument: vi.fn(async () => {}),
    listDocumentRefs: vi.fn(async () => []),
    getStoredDocument: vi.fn(async () => null),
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

const CONTEXT_DEFAULTS: ContextDefaults = {
  scopes: ["global"],
  trustTier: 2,
  sensitivity: "internal",
};

function makeInput(overrides: Partial<IndexDocumentInput> = {}): IndexDocumentInput {
  return {
    tenantId: "11111111-1111-1111-1111-111111111111",
    source: "confluence",
    sourceID: "page-1",
    sourceUrl: "https://example.com/page-1",
    title: "Page One",
    content: "paragraph one here\n\nparagraph two here",
    format: "plaintext",
    assertedAt: "2024-03-01T00:00:00Z",
    metadata: { space: "ENG" },
    contextDefaults: CONTEXT_DEFAULTS,
    ...overrides,
  };
}

function makeUseCase(opts: {
  tenantResolver?: TenantResolver;
  documentStore?: ReturnType<typeof fakeDocumentStore>;
  enricher?: Enricher;
  embedder?: ReturnType<typeof fakeEmbedder>;
  graphStore?: ReturnType<typeof fakeGraphStore>;
  enrichmentLayerConfigResolver?: EnrichmentLayerConfigResolver;
  ids?: string[];
}) {
  const tenantResolver = opts.tenantResolver ?? fakeTenantResolver();
  const documentStore = opts.documentStore ?? fakeDocumentStore();
  const enricher = opts.enricher ?? succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
  const embedder = opts.embedder ?? fakeEmbedder();
  const graphStore = opts.graphStore ?? fakeGraphStore();
  const enrichmentLayerConfigResolver = opts.enrichmentLayerConfigResolver ?? fakeEnrichmentLayerConfigResolver();
  const chunker = new DefaultChunker(wordCountTokenizer, {
    plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
  });

  let idCounter = 0;
  const ids = opts.ids;
  const generateChunkId = () => (ids ? ids[idCounter++]! : `generated-id-${idCounter++}`);

  const useCase = new IndexDocument({
    chunker,
    enricher,
    embedder,
    tenantResolver,
    documentStore,
    graphStore,
    enrichmentLayerConfigResolver,
    generateChunkId,
  });

  return { useCase, tenantResolver, documentStore, enricher, embedder, graphStore, enrichmentLayerConfigResolver };
}

describe("IndexDocument", () => {
  it("throws before any work when assertedAt does not parse, and never calls the tenant resolver or documentStore", async () => {
    const { useCase, tenantResolver, documentStore } = makeUseCase({});

    await expect(useCase.execute(makeInput({ assertedAt: "not-a-date" }))).rejects.toThrow(/assertedAt/i);

    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(documentStore.writeDocument).not.toHaveBeenCalled();
  });

  it("throws and never calls documentStore when the tenant is unusable", async () => {
    const { useCase, documentStore } = makeUseCase({
      tenantResolver: fakeTenantResolver({ ok: false, reason: "suspended" }),
    });

    await expect(useCase.execute(makeInput())).rejects.toThrow(/suspended/);

    expect(documentStore.writeDocument).not.toHaveBeenCalled();
  });

  it('passes the "index document" action label into the tenant-usability error message', async () => {
    const { useCase } = makeUseCase({
      tenantResolver: fakeTenantResolver({ ok: false, reason: "suspended" }),
    });

    // Exact message text, not just a fragment — proves the literal "index
    // document" action label (not some other/empty string) reaches
    // assertTenantUsable and is threaded into TenantUnusableError's message.
    await expect(useCase.execute(makeInput({ tenantId: "33333333-3333-3333-3333-333333333333" }))).rejects.toThrow(
      'cannot index document: tenant "33333333-3333-3333-3333-333333333333" is suspended',
    );
  });

  it("generates every chunk id before any enrich/embed call begins (compute-then-persist ordering)", async () => {
    const callOrder: string[] = [];
    let idsGenerated = 0;

    const enricher = {
      enrichChunk: vi.fn(async () => {
        callOrder.push(`enrich-after-${idsGenerated}-ids`);
        return { summary: "s", intent: "i", questions: ["q?"] };
      }),
      extractPropositions: vi.fn(),
      summarizeCluster: vi.fn(),
      extractEntities: vi.fn(),
      summarizeCommunity: vi.fn(),
    } as unknown as Enricher;

    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 4, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const documentStore = fakeDocumentStore();

    const useCase = new IndexDocument({
      chunker,
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
      generateChunkId: () => {
        idsGenerated++;
        return `id-${idsGenerated}`;
      },
    });

    const input = makeInput({ content: "one two three\n\nfour five six\n\nseven eight nine" });
    await useCase.execute(input);

    // All chunks' ids are generated (chunking + id-assignment) before the
    // first enrichChunk call runs.
    const totalChunks = documentStore.writes[0]!.doc.chunks.length;
    expect(totalChunks).toBeGreaterThan(1);
    expect(callOrder[0]).toBe(`enrich-after-${totalChunks}-ids`);
  });

  it("assembles the prefix-fused embedding input and parses summary/intent/questions into chunk metadata on enrichment success", async () => {
    const enrichment: ChunkEnrichment = { summary: "The gist.", intent: "Wants to know X.", questions: ["What is X?"] };
    const embedder = fakeEmbedder([1, 2, 3]);
    const { useCase, documentStore } = makeUseCase({
      enricher: succeedingEnricher(enrichment),
      embedder,
    });

    await useCase.execute(makeInput({ content: "just one paragraph" }));

    const [chunk] = documentStore.writes[0]!.doc.chunks;
    expect(chunk?.metadata).toEqual({ summary: "The gist.", intent: "Wants to know X.", questions: ["What is X?"] });
    expect(embedder.embed).toHaveBeenCalledWith(
      "Summary: The gist.\nIntent: Wants to know X.\nQuestions: What is X?\n\njust one paragraph",
    );
    expect(chunk?.embedding).toEqual([1, 2, 3]);
    expect(chunk?.embeddingModel).toBe("fake-embedder-v1");
  });

  it("degrades to raw-content embedding with empty metadata when enrichChunk throws, and still resolves successfully", async () => {
    const embedder = fakeEmbedder([9, 9, 9]);
    const { useCase, documentStore } = makeUseCase({
      enricher: failingEnricher(),
      embedder,
    });

    const result = await useCase.execute(makeInput({ content: "just one paragraph" }));

    const [chunk] = documentStore.writes[0]!.doc.chunks;
    expect(chunk?.metadata).toEqual({});
    expect(embedder.embed).toHaveBeenCalledWith("just one paragraph");
    expect(chunk?.embedding).toEqual([9, 9, 9]);
    // A degraded chunk is still written and still counted.
    expect(result.chunksIndexed).toBe(1);
  });

  it("still counts a degraded chunk in chunksIndexed alongside successfully enriched chunks", async () => {
    let call = 0;
    const enricher = {
      enrichChunk: vi.fn(async () => {
        call++;
        if (call === 1) throw new Error("transient failure");
        return { summary: "s", intent: "i", questions: ["q?"] };
      }),
      extractPropositions: vi.fn(),
      summarizeCluster: vi.fn(),
      extractEntities: vi.fn(),
      summarizeCommunity: vi.fn(),
    } as unknown as Enricher;

    const chunker = new DefaultChunker(wordCountTokenizer, {
      plaintext: { targetTokens: 4, prefixReserveTokens: 0, overlapTokens: 0 },
    });
    const documentStore = fakeDocumentStore();
    const useCase = new IndexDocument({
      chunker,
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver: fakeEnrichmentLayerConfigResolver(),
    });

    const result = await useCase.execute(
      makeInput({ content: "one two three\n\nfour five six" }),
    );

    expect(result.chunksIndexed).toBe(documentStore.writes[0]!.doc.chunks.length);
    expect(result.chunksIndexed).toBeGreaterThan(1);
  });

  it("derives one fact_context row per chunk from contextDefaults and the input's assertedAt, never now()", async () => {
    const before = Date.now();
    const { useCase, documentStore } = makeUseCase({});

    await useCase.execute(
      makeInput({
        content: "just one paragraph",
        assertedAt: "2019-06-15T08:00:00Z",
        contextDefaults: { scopes: ["team:x"], trustTier: 3, sensitivity: "confidential" },
      }),
    );

    const [chunk] = documentStore.writes[0]!.doc.chunks;
    expect(chunk?.factContext).toEqual({
      scopes: ["team:x"],
      scopeSource: "inherited",
      assertedAt: "2019-06-15T08:00:00Z",
      trustTier: 3,
      sensitivity: "confidential",
      epistemicStatus: "stated",
      components: [],
    });
    expect(new Date(chunk!.factContext.assertedAt).getTime()).toBeLessThan(before);
  });

  it("threads the input tenantId unchanged to documentStore and derives the tenant from nothing else", async () => {
    const { useCase, documentStore } = makeUseCase({});

    await useCase.execute(makeInput({ tenantId: "22222222-2222-2222-2222-222222222222" }));

    expect(documentStore.writeDocument).toHaveBeenCalledWith(
      "22222222-2222-2222-2222-222222222222",
      expect.anything(),
    );
  });

  it("calls documentStore.writeDocument exactly once with the fully-assembled bundle (single write transaction)", async () => {
    const { useCase, documentStore } = makeUseCase({});

    await useCase.execute(makeInput());

    expect(documentStore.writeDocument).toHaveBeenCalledTimes(1);
    const { doc } = documentStore.writes[0]!;
    expect(doc.source).toBe("confluence");
    expect(doc.sourceID).toBe("page-1");
    expect(doc.chunks.length).toBeGreaterThan(0);
  });

  it("propagates a documentStore failure rather than swallowing it", async () => {
    const documentStore = fakeDocumentStore();
    documentStore.writeDocument.mockImplementationOnce(async () => {
      throw new Error("db unreachable");
    });
    const { useCase } = makeUseCase({ documentStore });

    await expect(useCase.execute(makeInput())).rejects.toThrow("db unreachable");
  });
});

// Layer 4 — GraphRAG entity/relationship extraction (plan-phase-5.md
// "Layer 4 — GraphRAG"; this stage's task brief "indexing/'s WRITE PATH
// ONLY").
describe("IndexDocument — Layer 4 (entities/relationships)", () => {
  it("calls graphStore.upsertEntities with the aggregated extraction AFTER documentStore.writeDocument resolves, using its returned documentId", async () => {
    const callOrder: string[] = [];
    const documentStore = fakeDocumentStore({ documentId: "doc-77", chunksIndexed: 0 });
    documentStore.writeDocument.mockImplementationOnce(async (_tenantID, doc) => {
      callOrder.push("writeDocument");
      return { documentId: "doc-77", chunksIndexed: doc.chunks.length };
    });
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      callOrder.push("extractEntities");
      return {
        entities: [{ type: "service", name: "billing-api" }],
        relationships: [],
      };
    });
    const graphStore = fakeGraphStore();
    graphStore.upsertEntities.mockImplementationOnce(async (entities, documentId) => {
      callOrder.push("upsertEntities");
      graphStore.upsertCalls.push({ entities, documentId });
    });

    const { useCase } = makeUseCase({ documentStore, enricher, graphStore });
    await useCase.execute(makeInput({ content: "just one paragraph" }));

    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
    const [call] = graphStore.upsertCalls;
    expect(call!.documentId).toBe("doc-77");
    expect(call!.entities.entities).toEqual([{ type: "service", name: "billing-api" }]);
    // extractEntities (a cross-module Enricher call) runs during the compute
    // phase, still strictly before the persistence write — same ordering
    // rule as enrichChunk/extractPropositions (architecture rule 9).
    expect(callOrder).toEqual(["extractEntities", "writeDocument", "upsertEntities"]);
  });

  it("calls graphStore.upsertEntities when relationships were extracted even with zero entities", async () => {
    // Isolates the OR's second operand: entities.length is 0 here, so only
    // relationships.length > 0 can be responsible for triggering the call.
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const relationship = {
      fromEntity: { type: "service", name: "a" },
      toEntity: { type: "service", name: "b" },
      rel: "depends_on",
      context: { epistemicStatus: "stated" as const },
    };
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [],
      relationships: [relationship],
    });
    const graphStore = fakeGraphStore();

    const { useCase } = makeUseCase({ enricher, graphStore });
    await useCase.execute(makeInput());

    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
    const [writtenRelationship] = graphStore.upsertCalls[0]!.entities.relationships;
    expect(writtenRelationship?.fromEntity).toEqual({ type: "service", name: "a" });
    expect(writtenRelationship?.toEntity).toEqual({ type: "service", name: "b" });
    expect(writtenRelationship?.rel).toBe("depends_on");
  });

  it("skips the graphStore.upsertEntities call entirely when no entities or relationships were extracted", async () => {
    const { useCase, graphStore } = makeUseCase({});

    await useCase.execute(makeInput());

    expect(graphStore.upsertEntities).not.toHaveBeenCalled();
  });

  it("propagates a graphStore.upsertEntities failure rather than swallowing it", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "service", name: "x" }],
      relationships: [],
    });
    const graphStore = fakeGraphStore();
    graphStore.upsertEntities.mockImplementationOnce(async () => {
      throw new Error("age unreachable");
    });

    const { useCase } = makeUseCase({ enricher, graphStore });

    await expect(useCase.execute(makeInput())).rejects.toThrow("age unreachable");
  });

  it("multi-document-reference-safe: indexing two documents that both extract the same entity never deletes either document's contribution", async () => {
    // A minimal STATEFUL fake proving the safety property by construction:
    // upsertEntities only ever ADDS/MERGES (mirrors AgeGraphStore's real
    // ON-CONFLICT-upsert semantics) — there is no delete path to
    // accidentally invoke, exactly like the real GraphStore port (frozen
    // with no delete/remove method at all, see ReindexDocument's own
    // doc comment for the full reasoning).
    const entityKeys = new Set<string>();
    const graphStore = fakeGraphStore();
    graphStore.upsertEntities.mockImplementation(async (entities: EntityExtractionWrite) => {
      for (const entity of entities.entities) {
        entityKeys.add(`${entity.type}::${entity.name}`);
      }
    });

    const enricherForDocA = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricherForDocA.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "service", name: "shared-entity" }, { type: "service", name: "doc-a-only" }],
      relationships: [],
    });
    const { useCase: useCaseA } = makeUseCase({ enricher: enricherForDocA, graphStore });
    await useCaseA.execute(makeInput({ sourceID: "doc-a" }));

    expect([...entityKeys].sort()).toEqual(["service::doc-a-only", "service::shared-entity"]);

    const enricherForDocB = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricherForDocB.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "service", name: "shared-entity" }, { type: "service", name: "doc-b-only" }],
      relationships: [],
    });
    const { useCase: useCaseB } = makeUseCase({ enricher: enricherForDocB, graphStore });
    await useCaseB.execute(makeInput({ sourceID: "doc-b" }));

    // Both documents' entities survive, INCLUDING document A's own
    // contribution — indexing document B never disturbs it.
    expect([...entityKeys].sort()).toEqual([
      "service::doc-a-only",
      "service::doc-b-only",
      "service::shared-entity",
    ]);
  });
});

// Enrichment-layer-config gating (docs/plans/plan-improve-code-indexing.md
// Phase 5 — the default flip going live). Layer 2's own gating behavior
// (extractPropositions never called, ChunkWrite.propositions === []) is
// covered in ingest-pipeline.test.ts, since that's where the actual skip
// lives; these tests cover Layer 4's gating (the skip lives at THIS call
// site, not inside ingest-pipeline.ts) plus the resolver-failure degrade path
// and the regression guarantees this phase must not break.
describe("IndexDocument — enrichment layer config gating", () => {
  it("skips extractEntities and graphStore.upsertEntities entirely when layer4Enabled is false", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const graphStore = fakeGraphStore();
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: true, layer4Enabled: false });

    const { useCase } = makeUseCase({ enricher, graphStore, enrichmentLayerConfigResolver });
    await useCase.execute(makeInput());

    expect(enricher.extractEntities).not.toHaveBeenCalled();
    expect(graphStore.upsertEntities).not.toHaveBeenCalled();
  });

  it("still calls extractEntities and graphStore.upsertEntities when layer4Enabled is true", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "service", name: "x" }],
      relationships: [],
    });
    const graphStore = fakeGraphStore();
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: true, layer4Enabled: true });

    const { useCase } = makeUseCase({ enricher, graphStore, enrichmentLayerConfigResolver });
    await useCase.execute(makeInput());

    expect(enricher.extractEntities).toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });

  it("degrades to defaultEnrichmentLayerConfig(document.source) and still indexes when resolve() throws, logging the failure", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
      const resolverError = new Error("db unreachable");
      const enrichmentLayerConfigResolver: EnrichmentLayerConfigResolver = {
        resolve: vi.fn(async () => {
          throw resolverError;
        }),
      };

      const { useCase, documentStore } = makeUseCase({ enricher, enrichmentLayerConfigResolver });
      // source "confluence" (makeInput's default) -> defaultEnrichmentLayerConfig
      // falls back to { layer2Enabled: true, layer4Enabled: true }.
      const result = await useCase.execute(makeInput());

      // Never throws — the whole ingest still succeeds, degraded.
      expect(result.chunksIndexed).toBeGreaterThan(0);
      expect(documentStore.writeDocument).toHaveBeenCalledTimes(1);

      // The failure is logged, not silently swallowed.
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "indexing: resolveEnrichmentLayerConfig failed, falling back to source-type default",
        expect.objectContaining({
          tenantId: expect.any(String),
          source: "confluence",
          error: expect.objectContaining({ message: "db unreachable" }),
        }),
      );

      // The resolved (fallback) value is always logged too.
      expect(consoleLogSpy).toHaveBeenCalledWith(
        "indexing: resolved enrichment layer config",
        expect.objectContaining({ source: "confluence", layer2Enabled: true, layer4Enabled: true }),
      );

      // Degraded to the default for a non-code source -> both layers still ran.
      expect(enricher.extractPropositions).toHaveBeenCalled();
      expect(enricher.extractEntities).toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it("regression: a code document with an explicit layer2Enabled/layer4Enabled: true override still calls both layers exactly as today", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "symbol", name: "handler" }],
      relationships: [],
    });
    const graphStore = fakeGraphStore();
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: true, layer4Enabled: true });

    const { useCase } = makeUseCase({ enricher, graphStore, enrichmentLayerConfigResolver });
    await useCase.execute(makeInput({ source: "code" }));

    expect(enricher.extractPropositions).toHaveBeenCalled();
    expect(enricher.extractEntities).toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });

  it("regression: a non-code source is behaviorally unaffected (defaultEnrichmentLayerConfig keeps both layers on)", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
      entities: [{ type: "concept", name: "roadmap" }],
      relationships: [],
    });
    const graphStore = fakeGraphStore();
    // A resolver standing in for the real PgEnrichmentLayerConfigStore with
    // no override row saved — falls through to defaultEnrichmentLayerConfig.
    const enrichmentLayerConfigResolver: EnrichmentLayerConfigResolver = {
      resolve: vi.fn(async (_tenantId: string, source: string) =>
        source === "code" ? { layer2Enabled: false, layer4Enabled: false } : { layer2Enabled: true, layer4Enabled: true },
      ),
    };

    const { useCase } = makeUseCase({ enricher, graphStore, enrichmentLayerConfigResolver });
    await useCase.execute(makeInput({ source: "slack" }));

    expect(enricher.extractPropositions).toHaveBeenCalled();
    expect(enricher.extractEntities).toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });
});

// docs/plans/plan-code-ast-analysis.md Phase 3 — every port faked, no real
// Postgres (this stage's own testing requirement: "a companion fast unit
// test also pins the same 'codeParser present + language supported ->
// enricher.extractEntities never called' branch decision the integration
// test proves for real").
describe("IndexDocument — code-analysis (docs/plans/plan-code-ast-analysis.md Phase 3)", () => {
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

  function makeCodeInput(overrides: Partial<IndexDocumentInput> = {}): IndexDocumentInput {
    return makeInput({
      source: "code",
      format: "code",
      content: "function foo() {}",
      metadata: { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" },
      ...overrides,
    });
  }

  it("calls codeParser.parseFile exactly once, and NEVER calls enricher.extractEntities, when the document's language is supported and it parses successfully", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const codeParser = fakeCodeParser();
    const documentStore = fakeDocumentStore();
    const graphStore = fakeGraphStore();
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: false, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      enrichmentLayerConfigResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute(makeCodeInput());

    expect(codeParser.parseFile).toHaveBeenCalledTimes(1);
    expect(enricher.extractEntities).not.toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
    const write = documentStore.writes[0]!.doc;
    // AST-derived chunk boundary — the fixture unit's content verbatim, not
    // a regex approximation.
    expect(write.chunks.map((c) => c.content)).toEqual(["function foo() {}"]);
  });

  it("falls back to enricher.extractEntities when codeParser.parseFile returns null (parse failure)", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({ entities: [], relationships: [] });
    const codeParser = fakeCodeParser({ parseFile: null });
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: false, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute(makeCodeInput());

    expect(codeParser.parseFile).toHaveBeenCalledTimes(1);
    expect(enricher.extractEntities).toHaveBeenCalled();
  });

  it("degrades to the fallback path (never calls parseFile, never crashes) when the code document's metadata is missing a required field", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({ entities: [], relationships: [] });
    const codeParser = fakeCodeParser();
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: false, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    // repo/branch deliberately omitted from metadata.
    await expect(
      useCase.execute(makeCodeInput({ metadata: { language: "typescript", path: "src/a.ts" } })),
    ).resolves.toBeDefined();

    expect(codeParser.parseFile).not.toHaveBeenCalled();
    expect(enricher.extractEntities).toHaveBeenCalled();
  });

  it("never calls codeParser at all for a non-code document", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const codeParser = fakeCodeParser();
    const enrichmentLayerConfigResolver = fakeEnrichmentLayerConfigResolver({ layer2Enabled: true, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      enrichmentLayerConfigResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute(makeInput({ source: "confluence", format: "plaintext" }));

    expect(codeParser.supports).not.toHaveBeenCalled();
    expect(codeParser.parseFile).not.toHaveBeenCalled();
  });
});
