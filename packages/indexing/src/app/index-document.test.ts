// Unit tests for IndexDocument (plan-phase-2.md "Use-case orchestration for
// all four" testing requirement). Real Chunker (DefaultChunker) + fake
// Tokenizer (rule-testing rule 4 — Chunker is a type indexing owns outright,
// not faked); faked Embedder/Enricher/TenantResolver/DocumentStore at their
// port boundaries.

import type { CodeFileAnalysis, CodeParser } from "@knowhow/code-analysis";
import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

// Lets one test make the stamp classifier throw; defaults to the real function.
const stampMock = vi.hoisted(() => ({ fail: false }));
vi.mock("./ingest-pipeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ingest-pipeline.js")>();
  return {
    ...actual,
    stampBlockReason: (...args: Parameters<typeof actual.stampBlockReason>) => {
      if (stampMock.fail) throw new Error("classifier bug");
      return actual.stampBlockReason(...args);
    },
  };
});

import { DefaultChunker } from "../domain/chunking/default-chunker.js";
import type {
  ContextDefaults,
  DocumentWrite,
  EntityExtractionWrite,
  IndexDocumentInput,
  IndexDocumentResult,
} from "../domain/dtos.js";
import { resolveEffectivePolicy, sourcePolicyDefault } from "../domain/container-indexing-policy.js";
import type { ContainerIndexingPolicyResolver, DocumentStore, GraphStore, Tokenizer } from "../domain/ports.js";
import { IndexDocument, type IndexDocumentDeps } from "./index-document.js";
import type { DedupIncoming, DedupOutcome, DedupState } from "../domain/dtos.js";
import { computeIngestFingerprint, contentSha256 } from "../domain/dedup.js";
import { TenantUnusableError } from "./tenant-usability.js";

const wordCountTokenizer: Tokenizer = {
  countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length,
};

function fakeTenantResolver(resolution: TenantResolution = { ok: true, dbTarget: null }): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

// Always resolves to today's always-on default — the dedicated "Layer 2/4
// gating" and "resolver failure" tests below construct their own resolver
// fakes with different behavior.
function fakePolicyResolver(
  result: { layer2Enabled: boolean; layer4Enabled: boolean } = { layer2Enabled: true, layer4Enabled: true },
  llmEnrichment = true,
): ContainerIndexingPolicyResolver {
  return {
    resolve: vi.fn(async (req) =>
      resolveEffectivePolicy({ tenant: { ...result, llmEnrichment }, sourceDefault: sourcePolicyDefault(req.source, req.language) }),
    ),
  };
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
      return { ...result, chunksIndexed: doc.chunks.length, rowVersion: "row-1" };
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
  containerIndexingPolicyResolver?: ContainerIndexingPolicyResolver;
  ids?: string[];
  dedup?: IndexDocumentDeps["dedup"];
  onDedupOutcome?: IndexDocumentDeps["onDedupOutcome"];
  codeParser?: CodeParser;
  codeAnalysisConfig?: IndexDocumentDeps["codeAnalysisConfig"];
}) {
  const tenantResolver = opts.tenantResolver ?? fakeTenantResolver();
  const documentStore = opts.documentStore ?? fakeDocumentStore();
  const enricher = opts.enricher ?? succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
  const embedder = opts.embedder ?? fakeEmbedder();
  const graphStore = opts.graphStore ?? fakeGraphStore();
  const containerIndexingPolicyResolver = opts.containerIndexingPolicyResolver ?? fakePolicyResolver();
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
    containerIndexingPolicyResolver,
    generateChunkId,
    ...(opts.dedup ? { dedup: opts.dedup } : {}),
    ...(opts.codeParser ? { codeParser: opts.codeParser } : {}),
    ...(opts.codeAnalysisConfig ? { codeAnalysisConfig: opts.codeAnalysisConfig } : {}),
    ...(opts.onDedupOutcome ? { onDedupOutcome: opts.onDedupOutcome } : {}),
  });

  return { useCase, tenantResolver, documentStore, enricher, embedder, graphStore, containerIndexingPolicyResolver };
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
      containerIndexingPolicyResolver: fakePolicyResolver(),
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
      containerIndexingPolicyResolver: fakePolicyResolver(),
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
      return { documentId: "doc-77", chunksIndexed: doc.chunks.length, rowVersion: "row-1" };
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: true, layer4Enabled: false });

    const { useCase } = makeUseCase({ enricher, graphStore, containerIndexingPolicyResolver });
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: true, layer4Enabled: true });

    const { useCase } = makeUseCase({ enricher, graphStore, containerIndexingPolicyResolver });
    await useCase.execute(makeInput());

    expect(enricher.extractEntities).toHaveBeenCalled();
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });

  it("fails closed (no LLM call, document stamped llm_enrichment=false) and still indexes when the policy resolver throws, logging the failure", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
      const containerIndexingPolicyResolver: ContainerIndexingPolicyResolver = {
        resolve: vi.fn(async () => {
          throw new Error("db unreachable");
        }),
      };

      const { useCase, documentStore } = makeUseCase({ enricher, containerIndexingPolicyResolver });
      const result = await useCase.execute(makeInput({ containerKey: "chaptered" }));

      expect(result.chunksIndexed).toBeGreaterThan(0);
      expect(enricher.enrichChunk).not.toHaveBeenCalled();
      expect(enricher.extractPropositions).not.toHaveBeenCalled();
      expect(enricher.extractEntities).not.toHaveBeenCalled();
      expect(documentStore.writes[0]!.doc.llmEnrichment).toBe(false);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "indexing: policy unresolved, failing closed",
        expect.objectContaining({
          tenantId: expect.any(String),
          source: "confluence",
          containerKey: "chaptered",
          error: expect.objectContaining({ message: "db unreachable" }),
        }),
      );
      expect(consoleLogSpy).toHaveBeenCalledWith(
        "indexing: resolved indexing policy",
        expect.objectContaining({ llmEnrichment: false, resolvedFrom: "fail_closed" }),
      );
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: true, layer4Enabled: true });

    const { useCase } = makeUseCase({ enricher, graphStore, containerIndexingPolicyResolver });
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
    const containerIndexingPolicyResolver: ContainerIndexingPolicyResolver = {
      resolve: vi.fn(async (req: { source: string; language?: string | null }) =>
        resolveEffectivePolicy({
          tenant: req.source === "code" ? { layer2Enabled: false, layer4Enabled: false } : { layer2Enabled: true, layer4Enabled: true },
          sourceDefault: sourcePolicyDefault(req.source, req.language),
        }),
      ),
    };

    const { useCase } = makeUseCase({ enricher, graphStore, containerIndexingPolicyResolver });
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: false, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: false, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      containerIndexingPolicyResolver,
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: false, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      containerIndexingPolicyResolver,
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
    const containerIndexingPolicyResolver = fakePolicyResolver({ layer2Enabled: true, layer4Enabled: true });

    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      containerIndexingPolicyResolver,
      codeParser,
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute(makeInput({ source: "confluence", format: "plaintext" }));

    expect(codeParser.supports).not.toHaveBeenCalled();
    expect(codeParser.parseFile).not.toHaveBeenCalled();
  });
});

describe("IndexDocument ingest-dedup inertness (plan-workstream-7.md Phase 3)", () => {
  it("always writes a code document and attaches no ingest fingerprint (its updated_at keeps advancing, D18)", async () => {
    const { useCase, documentStore } = makeUseCase({});

    await useCase.execute(
      makeInput({
        source: "code",
        format: "code",
        content: "function foo() {}",
        metadata: { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" },
      }),
    );

    expect(documentStore.writeDocument).toHaveBeenCalledTimes(1);
    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
  });

  it("writes a non-code document with no fingerprint while nothing computes one (NULL stamp, full path)", async () => {
    const { useCase, documentStore } = makeUseCase({});

    await useCase.execute(makeInput());

    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
  });
});

describe("IndexDocument visibility validation", () => {
  it("rejects a note-source write without visibility and never writes", async () => {
    const { useCase, documentStore } = makeUseCase({});
    await expect(useCase.execute(makeInput({ source: "agent-notes" }))).rejects.toThrow(/requires an explicit visibility/);
    expect(documentStore.writes).toHaveLength(0);
  });

  it("rejects a belief-source write without visibility, and a private one without an owner", async () => {
    const { useCase, documentStore } = makeUseCase({});
    await expect(useCase.execute(makeInput({ source: "agent-beliefs" }))).rejects.toThrow(/requires an explicit visibility/);
    await expect(useCase.execute(makeInput({ source: "agent-beliefs", visibility: "private" }))).rejects.toThrow(/ownerSubject/);
    expect(documentStore.writes).toHaveLength(0);
  });

  it("rejects a private write without an owner", async () => {
    const { useCase } = makeUseCase({});
    await expect(useCase.execute(makeInput({ visibility: "private" }))).rejects.toThrow(/ownerSubject/);
  });

  it.each([
    ["a group write without a group id", { visibility: "group" as const, ownerSubject: "user:a" }, /requires groupId/],
    ["a group id on an org write", { visibility: "org" as const, groupId: "33333333-3333-3333-3333-333333333333" }, /only valid with group visibility/],
    ["a group id on a private write", { visibility: "private" as const, ownerSubject: "user:a", groupId: "33333333-3333-3333-3333-333333333333" }, /only valid with group visibility/],
  ])("rejects %s and never writes", async (_l, over, message) => {
    const { useCase, documentStore } = makeUseCase({});
    await expect(useCase.execute(makeInput({ source: "agent-notes", ...over }))).rejects.toThrow(message);
    expect(documentStore.writes).toHaveLength(0);
  });

  it("accepts a group note with its group id and carries both to the write and the dedup lookup", async () => {
    const { useCase, documentStore } = makeUseCase({});
    const G = "33333333-3333-3333-3333-333333333333";
    await useCase.execute(makeInput({ source: "agent-notes", visibility: "group", ownerSubject: "user:a", groupId: G }));
    expect(documentStore.writes[0]!.doc).toMatchObject({ visibility: "group", ownerSubject: "user:a", groupId: G });
  });

  it("accepts a note with explicit visibility and carries it to the write", async () => {
    const { useCase, documentStore } = makeUseCase({});
    await useCase.execute(makeInput({ source: "agent-notes", visibility: "private", ownerSubject: "user:a" }));
    expect(documentStore.writes[0]!.doc).toMatchObject({ visibility: "private", ownerSubject: "user:a" });
  });
});

describe("IndexDocument share stamp", () => {
  it("passes sharedBy and sharedAt through to the stored document", async () => {
    const { useCase, documentStore } = makeUseCase({});
    await useCase.execute(makeInput({ source: "agent-notes", visibility: "org", ownerSubject: "user:a", sharedBy: "user:a", sharedAt: "2026-12-27T10:00:00.000Z" }));
    expect(documentStore.writes[0]!.doc).toMatchObject({ sharedBy: "user:a", sharedAt: "2026-12-27T10:00:00.000Z" });
  });
});

describe("IndexDocument shadow-mode ingest dedup (plan-workstream-7.md Phase 4)", () => {
  const OFF_LAYERS = { layer2Enabled: false, layer4Enabled: false };
  const L2_ONLY = { layer2Enabled: true, layer4Enabled: false };
  const DEDUP_CFG = { chunkerId: "chunker-1", salt: "salt-1" };

  function setup(opts: {
    state?: DedupState | null | Error;
    layers?: { layer2Enabled: boolean; layer4Enabled: boolean };
    enricher?: Enricher;
    onOutcome?: (o: DedupOutcome) => void;
    documentStore?: ReturnType<typeof fakeDocumentStore>;
    graphStore?: ReturnType<typeof fakeGraphStore>;
    mode?: "enforce";
  }) {
    const calls: Array<{ incoming: DedupIncoming; timeoutMs: number }> = [];
    const store = {
      getDedupState: vi.fn(async (_t: string, _s: string, _id: string, incoming: DedupIncoming, timeoutMs: number) => {
        calls.push({ incoming, timeoutMs });
        if (opts.state instanceof Error) throw opts.state;
        return opts.state ?? null;
      }),
      confirmIngest: vi.fn(async (_t: string, _d: string, _v: string, _f: string, _ms: number) => true),
      touchUnchanged: vi.fn(async (_t: string, _d: string, _f: string, _ms: number) => true),
    };
    const outcomes: DedupOutcome[] = [];
    const h = makeUseCase({
      dedup: { store, ...DEDUP_CFG, ...(opts.mode ? { mode: opts.mode } : {}) },
      onDedupOutcome: opts.onOutcome ?? ((o) => outcomes.push(o)),
      containerIndexingPolicyResolver: fakePolicyResolver(opts.layers ?? OFF_LAYERS),
      ...(opts.enricher ? { enricher: opts.enricher } : {}),
      ...(opts.documentStore ? { documentStore: opts.documentStore } : {}),
      ...(opts.graphStore ? { graphStore: opts.graphStore } : {}),
    });
    return { ...h, store, calls, outcomes };
  }

  function fingerprintFor(input: IndexDocumentInput, layers = OFF_LAYERS): string {
    return computeIngestFingerprint({
      contentSha256: contentSha256(input.content),
      format: input.format,
      contextDefaults: input.contextDefaults,
      assertedAt: input.assertedAt,
      embedderModel: "fake-embedder-v1",
      layerConfig: { llmEnrichment: true, ...layers },
      ...DEDUP_CFG,
    });
  }

  it("counts shadow_would_skip but still writes and stamps when stamp, row and chunks all match", async () => {
    const input = makeInput();
    const { useCase, documentStore, outcomes } = setup({
      state: { documentId: "d", ingestFingerprint: fingerprintFor(input), rowMatches: true, chunkCount: 2 },
    });

    await useCase.execute(input);

    expect(documentStore.writes).toHaveLength(1);
    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBe(fingerprintFor(input));
    expect(outcomes).toEqual([
      expect.objectContaining({ decision: "shadow_would_skip", stamp: "stamped", source: "confluence" }),
    ]);
    expect(outcomes[0]!.contentBytes).toBe(Buffer.byteLength(input.content, "utf8"));
  });

  it("passes getDedupState the same title/url/metadata that writeDocument persists", async () => {
    const { useCase, documentStore, calls } = setup({ state: null });

    await useCase.execute(makeInput());

    const doc = documentStore.writes[0]!.doc;
    expect(calls[0]!.incoming).toEqual({
      contentSha256: contentSha256(doc.content),
      title: doc.title,
      sourceUrl: doc.sourceUrl,
      metadata: doc.metadata,
      visibility: "org",
      ownerSubject: null,
      groupId: null,
    });
    expect(JSON.stringify(doc.metadata)).toContain("__knowhowIndexingReindexDefaults");
  });

  it.each([
    ["no stored row", null, "write_no_state"],
    ["NULL stamp", { documentId: "d", ingestFingerprint: null, rowMatches: true, chunkCount: 1 }, "write_fingerprint_null"],
    ["different stamp", { documentId: "d", ingestFingerprint: "x", rowMatches: true, chunkCount: 1 }, "write_fingerprint_changed"],
    ["row mismatch", "MATCH", "write_stored_row_mismatch"],
    ["zero chunks", "MATCH0", "write_no_chunks"],
  ] as const)("writes and counts %s as %s", async (_label, st, expected) => {
    const input = makeInput();
    const fp = fingerprintFor(input);
    const state =
      st === "MATCH"
        ? { documentId: "d", ingestFingerprint: fp, rowMatches: false, chunkCount: 1 }
        : st === "MATCH0"
          ? { documentId: "d", ingestFingerprint: fp, rowMatches: true, chunkCount: 0 }
          : st;
    const { useCase, documentStore, outcomes } = setup({ state });

    await useCase.execute(input);

    expect(documentStore.writes).toHaveLength(1);
    expect(outcomes.map((o) => o.decision)).toEqual([expected]);
  });

  const tsInput = () =>
    makeInput({ source: "code", format: "code", content: "function a() {}", metadata: { language: "typescript", path: "a.ts", repo: "r", branch: "main" } });

  it("looks up and stamps a code document like any other", async () => {
    const { useCase, documentStore, store, outcomes } = setup({ state: null });

    await useCase.execute(tsInput());

    expect(store.getDedupState).toHaveBeenCalledTimes(1);
    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeDefined();
    expect(outcomes.map((o) => [o.decision, o.stamp])).toEqual([["write_no_state", "stamped"]]);
  });

  it.each([
    ["hit the ingest timeout", false, 500],
    ["failed at once (syntax error, size guard)", true, 5],
  ])("a parse that returned null and %s: stamped = %s", async (_label, stamped, elapsedMs) => {
    vi.useFakeTimers();
    try {
      const codeParser: CodeParser = {
        supports: () => true,
        parseFile: () => {
          vi.advanceTimersByTime(elapsedMs);
          return null;
        },
      };
      const store = { getDedupState: vi.fn(async () => null), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) };
      const { useCase, documentStore } = makeUseCase({
        dedup: { store, ...DEDUP_CFG },
        containerIndexingPolicyResolver: fakePolicyResolver(OFF_LAYERS),
        codeParser,
        codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
      });

      await useCase.execute(tsInput());

      expect(documentStore.writes[0]!.doc.ingestFingerprint !== undefined).toBe(stamped);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails open on a lookup error: writes unstamped, counts error_open, throws nothing", async () => {
    const err = Object.assign(new Error("canceling statement"), { code: "57014" });
    const { useCase, documentStore, outcomes } = setup({ state: err });

    await expect(useCase.execute(makeInput())).resolves.toBeDefined();

    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
    expect(outcomes[0]).toMatchObject({ decision: "error_open", stamp: "none", errorClass: "timeout" });
  });

  it("does not stamp a degraded ingest (Layer 2 extraction failed) and stamps the clean redelivery", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
    (enricher.extractPropositions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("llm down")).mockResolvedValue([]);
    const { useCase, documentStore, outcomes } = setup({ state: null, layers: L2_ONLY, enricher });

    await useCase.execute(makeInput());
    await useCase.execute(makeInput());

    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
    expect(documentStore.writes[1]!.doc.ingestFingerprint).toBe(fingerprintFor(makeInput(), L2_ONLY));
    expect(outcomes.map((o) => o.stamp)).toEqual(["degraded", "stamped"]);
  });

  it("classifies a pg pool-acquire timeout (no SQLSTATE) and a TimeoutError as timeout", async () => {
    for (const err of [new Error("timeout exceeded when trying to connect"), Object.assign(new Error("x"), { name: "TimeoutError" })]) {
      const { useCase, outcomes } = setup({ state: err });
      await useCase.execute(makeInput());
      expect(outcomes[0]).toMatchObject({ decision: "error_open", errorClass: "timeout" });
    }
  });

  it("fails open as error_open/other on an unusable-tenant error from the store and still writes", async () => {
    const { useCase, documentStore, outcomes } = setup({ state: new TenantUnusableError("t", "suspended", "get dedup state") });

    await useCase.execute(makeInput());

    expect(documentStore.writes).toHaveLength(1);
    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
    expect(outcomes[0]).toMatchObject({ decision: "error_open", errorClass: "other" });
  });

  it("never calls getDedupState when assertTenantUsable throws", async () => {
    const store = { getDedupState: vi.fn(async () => null), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) };
    const { useCase } = makeUseCase({
      tenantResolver: fakeTenantResolver({ ok: false, reason: "suspended" }),
      dedup: { store, ...DEDUP_CFG },
    });

    await expect(useCase.execute(makeInput())).rejects.toBeInstanceOf(TenantUnusableError);

    expect(store.getDedupState).not.toHaveBeenCalled();
  });

  it("a throwing stamp classifier leaves the write unstamped, counts stamp=error, keeps the decision, emits one outcome", async () => {
    stampMock.fail = true;
    try {
      const { useCase, documentStore, outcomes } = setup({ state: null });
      await useCase.execute(makeInput());

      expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({ decision: "write_no_state", stamp: "error" });
    } finally {
      stampMock.fail = false;
    }
  });

  describe("stamp classification at the use-case level", () => {
    const withProp = (supersedesRef?: string): Enricher => {
      const e = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
      (e.extractPropositions as ReturnType<typeof vi.fn>).mockResolvedValue([
        { content: "a fact", context: { epistemicStatus: "stated", ...(supersedesRef ? { supersedesRef } : {}) } },
      ]);
      return e;
    };

    it("a proposition with supersedesRef is supersession_pending (unstamped); the same ref-less doc is stamped", async () => {
      const ref = setup({ state: null, layers: L2_ONLY, enricher: withProp("old fact") });
      const plain = setup({ state: null, layers: L2_ONLY, enricher: withProp() });

      await ref.useCase.execute(makeInput());
      await plain.useCase.execute(makeInput());

      expect(ref.documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
      expect(ref.outcomes[0]!.stamp).toBe("supersession_pending");
      expect(plain.documentStore.writes[0]!.doc.ingestFingerprint).toBeDefined();
      expect(plain.outcomes[0]!.stamp).toBe("stamped");
    });

    it("a relationship with supersedesRef is supersession_pending", async () => {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
      (enricher.extractEntities as ReturnType<typeof vi.fn>).mockResolvedValue({
        entities: [],
        relationships: [
          {
            fromEntity: { type: "person", name: "Ada" },
            toEntity: { type: "service", name: "Svc" },
            rel: "owns",
            context: { epistemicStatus: "stated", supersedesRef: "old" },
          },
        ],
      });
      const { useCase, outcomes } = setup({ state: null, layers: { layer2Enabled: false, layer4Enabled: true }, enricher });

      await useCase.execute(makeInput());

      expect(outcomes[0]!.stamp).toBe("supersession_pending");
    });

    it("Layer 4 off + Layer 2 on + no refs is stamped", async () => {
      const { useCase, outcomes } = setup({ state: null, layers: L2_ONLY, enricher: withProp() });
      await useCase.execute(makeInput());
      expect(outcomes[0]!.stamp).toBe("stamped");
    });

    it("a Layer 1 (enrichChunk) degrade is degraded", async () => {
      const { useCase, documentStore, outcomes } = setup({ state: null, enricher: failingEnricher() });
      await useCase.execute(makeInput());
      expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
      expect(outcomes[0]!.stamp).toBe("degraded");
    });

    it("a Layer 4 per-chunk (extractEntities) degrade is degraded", async () => {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
      (enricher.extractEntities as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("llm down"));
      const { useCase, outcomes } = setup({ state: null, layers: { layer2Enabled: false, layer4Enabled: true }, enricher });
      await useCase.execute(makeInput());
      expect(outcomes[0]!.stamp).toBe("degraded");
    });
  });

  describe("enforce mode", () => {
    const stamped = (input: IndexDocumentInput): DedupState => ({ documentId: "d", ingestFingerprint: fingerprintFor(input), rowMatches: true, chunkCount: 2 });

    it("F2: an unchanged re-write with a new expiresAt skips the write but refreshes the expiry through the touch", async () => {
      const h = setup({ mode: "enforce", state: stamped(makeInput()) });
      const expiresAt = "2027-02-01T00:00:00.000Z";
      await expect(h.useCase.execute(makeInput({ expiresAt }))).resolves.toEqual({ documentId: "d", chunksIndexed: 2 });
      expect(h.store.touchUnchanged).toHaveBeenCalledWith(makeInput().tenantId, "d", fingerprintFor(makeInput()), 2000, expiresAt);
      expect(h.embedder.embed).not.toHaveBeenCalled();
    });

    it("touches and skips an unchanged document with no enricher, embedder or write", async () => {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
      const h = setup({ mode: "enforce", state: stamped(makeInput()), enricher });

      await expect(h.useCase.execute(makeInput())).resolves.toEqual({ documentId: "d", chunksIndexed: 2 });

      expect(h.store.touchUnchanged).toHaveBeenCalledWith(makeInput().tenantId, "d", fingerprintFor(makeInput()), 2000);
      expect(enricher.enrichChunk).not.toHaveBeenCalled();
      expect(h.embedder.embed).not.toHaveBeenCalled();
      expect(h.documentStore.writes).toHaveLength(0);
      expect(h.outcomes).toEqual([expect.objectContaining({ decision: "unchanged_skip", stamp: "none" })]);
    });

    it.each([
      ["changed content", makeInput({ content: "something else entirely" }), {}],
      ["changed policy", makeInput(), { layers: L2_ONLY }],
    ])("writes on %s", async (_label, delivery, opts) => {
      const h = setup({ mode: "enforce", state: stamped(makeInput()), ...opts });
      await h.useCase.execute(delivery);
      expect(h.documentStore.writes).toHaveLength(1);
      expect(h.store.touchUnchanged).not.toHaveBeenCalled();
      expect(h.outcomes[0]!.decision).toBe("write_fingerprint_changed");
    });

    it("does not skip a byte-identical re-push whose visibility flipped org to private", async () => {
      const h = setup({ mode: "enforce", state: stamped(makeInput()) });
      await h.useCase.execute(makeInput({ visibility: "private", ownerSubject: "user:a" }));
      expect(h.documentStore.writes).toHaveLength(1);
      expect(h.documentStore.writes[0]!.doc).toMatchObject({ visibility: "private", ownerSubject: "user:a" });
      expect(h.outcomes[0]!.decision).toBe("write_fingerprint_changed");
    });

    it.each([
      ["a stamp made with another salt", computeIngestFingerprint({ contentSha256: contentSha256(makeInput().content), format: makeInput().format, contextDefaults: makeInput().contextDefaults, assertedAt: makeInput().assertedAt, embedderModel: "fake-embedder-v1", layerConfig: { llmEnrichment: true, ...OFF_LAYERS }, ...DEDUP_CFG, salt: "old" }), "write_fingerprint_changed"],
      ["a NULL stamp", null, "write_fingerprint_null"],
    ])("writes on %s", async (_label, ingestFingerprint, decision) => {
      const h = setup({ mode: "enforce", state: { ...stamped(makeInput()), ingestFingerprint } });
      await h.useCase.execute(makeInput());
      expect(h.documentStore.writes).toHaveLength(1);
      expect(h.outcomes[0]!.decision).toBe(decision);
    });

    it.each([
      ["returns false", async (): Promise<boolean> => false],
      ["throws", async (): Promise<boolean> => { throw new Error("db down"); }],
    ])("writes and counts write_touch_missed when the touch %s", async (_label, touch) => {
      const h = setup({ mode: "enforce", state: stamped(makeInput()) });
      h.store.touchUnchanged.mockImplementationOnce(touch);

      await h.useCase.execute(makeInput());

      expect(h.documentStore.writes).toHaveLength(1);
      expect(h.documentStore.writes[0]!.doc.ingestFingerprint).toBe(fingerprintFor(makeInput()));
      expect(h.outcomes).toEqual([expect.objectContaining({ decision: "write_touch_missed", stamp: "stamped" })]);
    });
  });

  describe("a document that needs a graph write", () => {
    const withEntity = () =>
      ({
        ...succeedingEnricher({ summary: "s", intent: "i", questions: [] }),
        extractEntities: vi.fn(async () => ({ entities: [{ type: "person", name: "Ada" }], relationships: [] })),
      }) as unknown as Enricher;
    const layers = { layer2Enabled: false, layer4Enabled: true };

    it("is written unstamped, then confirmed with the written row version after the graph write", async () => {
      const graphStore = fakeGraphStore();
      const h = setup({ state: null, layers, enricher: withEntity(), graphStore });

      const result = await h.useCase.execute(makeInput());

      expect(h.documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
      expect(h.store.confirmIngest).toHaveBeenCalledWith(makeInput().tenantId, "doc-1", "row-1", fingerprintFor(makeInput(), layers), 2000);
      expect(h.store.confirmIngest.mock.invocationCallOrder[0]!).toBeGreaterThan(graphStore.upsertEntities.mock.invocationCallOrder[0]!);
      expect(h.outcomes[0]!.stamp).toBe("stamped");
      expect(result).toEqual({ documentId: "doc-1", chunksIndexed: 1 });
    });

    it("gets no stamp when the graph write fails", async () => {
      const graphStore = fakeGraphStore();
      graphStore.upsertEntities.mockRejectedValueOnce(new Error("graph down"));
      const h = setup({ state: null, layers, enricher: withEntity(), graphStore });

      await expect(h.useCase.execute(makeInput())).rejects.toThrow("graph down");

      expect(h.store.confirmIngest).not.toHaveBeenCalled();
      expect(h.outcomes[0]!.stamp).toBe("graph_pending");
    });

    it.each([
      ["the row changed since the write", async () => false],
      ["the confirm throws", async (): Promise<boolean> => { throw new Error("db down"); }],
    ])("counts stamp=error and still succeeds when %s", async (_label, confirm) => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const h = setup({ state: null, layers, enricher: withEntity() });
        h.store.confirmIngest.mockImplementationOnce(confirm);

        await expect(h.useCase.execute(makeInput())).resolves.toBeDefined();

        expect(h.outcomes[0]!.stamp).toBe("error");
        expect(consoleErrorSpy).toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });

  it("emits exactly one outcome even when writeDocument throws, and the error still propagates", async () => {
    const documentStore = fakeDocumentStore();
    documentStore.writeDocument.mockRejectedValueOnce(new Error("db down"));
    const { useCase, outcomes } = setup({ state: null, documentStore });

    await expect(useCase.execute(makeInput())).rejects.toThrow("db down");

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.stamp).toBe("stamped");
  });

  it("swallows a throwing onDedupOutcome callback", async () => {
    const { useCase } = setup({
      state: null,
      onOutcome: () => {
        throw new Error("telemetry down");
      },
    });

    await expect(useCase.execute(makeInput())).resolves.toBeDefined();
  });

  it("changes the stamped fingerprint when embedder model, layer config, chunker or salt changes", async () => {
    const stampOf = async (o: { embedder?: ReturnType<typeof fakeEmbedder>; layers?: typeof OFF_LAYERS; cfg?: Partial<typeof DEDUP_CFG> }) => {
      const store = { getDedupState: vi.fn(async () => null), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) };
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
      (enricher.extractPropositions as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      const h = makeUseCase({
        enricher,
        dedup: { store, ...DEDUP_CFG, ...o.cfg },
        containerIndexingPolicyResolver: fakePolicyResolver(o.layers ?? OFF_LAYERS),
        ...(o.embedder ? { embedder: o.embedder } : {}),
      });
      await h.useCase.execute(makeInput());
      return h.documentStore.writes[0]!.doc.ingestFingerprint;
    };
    const variants = [
      await stampOf({}),
      await stampOf({ embedder: { ...fakeEmbedder(), model: "other-model" } }),
      await stampOf({ layers: { layer2Enabled: true, layer4Enabled: false } }),
      await stampOf({ cfg: { chunkerId: "chunker-2" } }),
      await stampOf({ cfg: { salt: "salt-2" } }),
    ];
    expect(variants.every((v) => v !== undefined)).toBe(true);
    expect(new Set(variants).size).toBe(variants.length);
  });

  it("does nothing (no lookup, no fingerprint, no outcome) when dedup is not wired", async () => {
    const onDedupOutcome = vi.fn();
    const { useCase, documentStore } = makeUseCase({ onDedupOutcome });

    await useCase.execute(makeInput());

    expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
    expect(onDedupOutcome).not.toHaveBeenCalled();
  });
});

// docs/plans/plan-container-indexing-policy.md Phase 2 — Layer 1/2/4 gates,
// container-key threading, fail-closed, fingerprint and the skip counter.
describe("IndexDocument — container indexing policy (plan-container-indexing-policy.md Phase 2)", () => {
  const ALL_ON = { layer2Enabled: true, layer4Enabled: true };
  const CODE_ANALYSIS: CodeFileAnalysis = {
    units: [{ content: "function foo() {}", symbol: { kind: "function", name: "foo", qualifiedName: "acme/repo:main:src/a.ts#foo", localCalls: [] } }],
    imports: [],
  };
  const codeParser = (): CodeParser => ({ supports: vi.fn(() => true), parseFile: vi.fn(() => CODE_ANALYSIS) });
  const codeInput = (o: Partial<IndexDocumentInput> = {}) =>
    makeInput({ source: "code", format: "code", content: "function foo() {}", metadata: { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" }, ...o });

  function llmCalls(enricher: Enricher): number {
    return [enricher.enrichChunk, enricher.extractPropositions, enricher.extractEntities].reduce(
      (n, fn) => n + (fn as ReturnType<typeof vi.fn>).mock.calls.length,
      0,
    );
  }

  it("makes zero Enricher calls for plaintext when llmEnrichment is off, still embedding raw content with empty prefix metadata", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const { useCase, documentStore, embedder } = makeUseCase({ enricher, containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, false) });

    const result = await useCase.execute(makeInput());

    expect(llmCalls(enricher)).toBe(0);
    expect(result.chunksIndexed).toBeGreaterThan(0);
    const chunk = documentStore.writes[0]!.doc.chunks[0]!;
    expect(chunk.metadata).toEqual({});
    expect(chunk.propositions).toEqual([]);
    expect(embedder.embed).toHaveBeenCalledWith(chunk.content);
  });

  it("makes zero Enricher calls for thread-format and non-AST code documents when llmEnrichment is off", async () => {
    for (const input of [makeInput({ format: "thread" }), codeInput()]) {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
      const { useCase } = makeUseCase({ enricher, containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, false) });
      await useCase.execute(input);
      expect(llmCalls(enricher)).toBe(0);
    }
  });

  it("still produces static AST entities (zero LLM calls) for AST-covered code when llmEnrichment is off", async () => {
    const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
    const graphStore = fakeGraphStore();
    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore,
      containerIndexingPolicyResolver: fakePolicyResolver({ layer2Enabled: false, layer4Enabled: true }, false),
      codeParser: codeParser(),
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute(codeInput());

    expect(llmCalls(enricher)).toBe(0);
    expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
  });

  it("does not write static AST entities when the layer 4 setting itself is off, even with the master switch on", async () => {
    const graphStore = fakeGraphStore();
    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher: succeedingEnricher({ summary: "s", intent: "i", questions: [] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore,
      containerIndexingPolicyResolver: fakePolicyResolver({ layer2Enabled: false, layer4Enabled: false }, true),
      codeParser: codeParser(),
      codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
    });

    await useCase.execute(codeInput());

    expect(graphStore.upsertEntities).not.toHaveBeenCalled();
  });

  it("threads containerKey to the resolver and persists it, with llm_enrichment true, on a normal ingest", async () => {
    const resolver = fakePolicyResolver();
    const { useCase, documentStore } = makeUseCase({ containerIndexingPolicyResolver: resolver });

    await useCase.execute(makeInput({ containerKey: "ENG" }));

    expect(resolver.resolve).toHaveBeenCalledWith(expect.objectContaining({ source: "confluence", containerKey: "ENG" }));
    expect(documentStore.writes[0]!.doc).toMatchObject({ containerKey: "ENG", llmEnrichment: true });
  });

  it("still accepts the old input shape with no containerKey (resolves with no container layer, stores NULL)", async () => {
    const resolver = fakePolicyResolver();
    const { useCase, documentStore } = makeUseCase({ containerIndexingPolicyResolver: resolver });

    await useCase.execute(makeInput());

    expect(resolver.resolve).toHaveBeenCalledWith(expect.objectContaining({ containerKey: undefined }));
    expect(documentStore.writes[0]!.doc.containerKey).toBeNull();
  });

  it("never dedup-stamps a fail-closed ingest and reports the policy_unresolved stamp reason", async () => {
    const outcomes: DedupOutcome[] = [];
    const store = { getDedupState: vi.fn(async () => null), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) };
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { useCase, documentStore } = makeUseCase({
        dedup: { store, chunkerId: "c", salt: "s" },
        onDedupOutcome: (o) => outcomes.push(o),
        containerIndexingPolicyResolver: { resolve: vi.fn(async () => { throw new Error("down"); }) },
      });
      await useCase.execute(makeInput());
      expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeUndefined();
      expect(outcomes[0]!.stamp).toBe("policy_unresolved");
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it("does not treat a deliberate policy skip as a degrade: no failure log, and the dedup stamp is still allowed", async () => {
    const outcomes: DedupOutcome[] = [];
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { useCase, documentStore } = makeUseCase({
        dedup: { store: { getDedupState: vi.fn(async () => null), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) }, chunkerId: "c", salt: "s" },
        onDedupOutcome: (o) => outcomes.push(o),
        containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, false),
      });
      await useCase.execute(makeInput());
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(outcomes[0]!.stamp).toBe("stamped");
      expect(documentStore.writes[0]!.doc.ingestFingerprint).toBeDefined();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("changes the ingest fingerprint when the effective policy flips", async () => {
    const fingerprintWith = async (llm: boolean) => {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: [] });
      (enricher.extractPropositions as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      const { useCase, documentStore } = makeUseCase({
        enricher,
        dedup: { store: { getDedupState: vi.fn(async () => null), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) }, chunkerId: "c", salt: "s" },
        containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, llm),
      });
      await useCase.execute(makeInput());
      return documentStore.writes[0]!.doc.ingestFingerprint;
    };
    const on = await fingerprintWith(true);
    const off = await fingerprintWith(false);
    expect(on).toBeDefined();
    expect(off).toBeDefined();
    expect(on).not.toBe(off);
  });

  it("reports each skipped layer with reason=policy, only entities for non-AST documents, and swallows a throwing callback", async () => {
    const skipped: Array<{ layer: string; reason: string; tier: string }> = [];
    const direct = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher: succeedingEnricher({ summary: "s", intent: "i", questions: [] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, false),
      onLlmSkipped: (e) => skipped.push(e),
    });
    await direct.execute(makeInput());
    expect(skipped).toEqual([
      { layer: "enrich_chunk", reason: "policy", tier: "tenant" },
      { layer: "propositions", reason: "policy", tier: "tenant" },
      { layer: "entities", reason: "policy", tier: "tenant" },
    ]);

    const throwing = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher: succeedingEnricher({ summary: "s", intent: "i", questions: [] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, false),
      onLlmSkipped: () => {
        throw new Error("telemetry down");
      },
    });
    await expect(throwing.execute(makeInput())).resolves.toBeDefined();
  });

  it("emits LLM skips only after the dedup lookup has run (not before the dedup decision)", async () => {
    const order: string[] = [];
    const useCase = new IndexDocument({
      chunker: new DefaultChunker(wordCountTokenizer, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher: succeedingEnricher({ summary: "s", intent: "i", questions: [] }),
      embedder: fakeEmbedder(),
      tenantResolver: fakeTenantResolver(),
      documentStore: fakeDocumentStore(),
      graphStore: fakeGraphStore(),
      containerIndexingPolicyResolver: fakePolicyResolver(ALL_ON, false),
      dedup: {
        store: { getDedupState: vi.fn(async () => { order.push("dedup"); return null; }), confirmIngest: vi.fn(async () => true), touchUnchanged: vi.fn(async () => true) },
        chunkerId: "c", salt: "s",
      },
      onLlmSkipped: () => order.push("skip"),
    });
    await useCase.execute(makeInput());
    expect(order[0]).toBe("dedup");
    expect(order.filter((e) => e === "skip")).toHaveLength(3);
  });

  it("fail-closed on a code document: zero Enricher calls, but the zero-LLM AST static entities are still produced", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const enricher = succeedingEnricher({ summary: "s", intent: "i", questions: ["q?"] });
      const graphStore = fakeGraphStore();
      const codeParser: CodeParser = {
        supports: vi.fn(() => true),
        parseFile: vi.fn((): CodeFileAnalysis => ({
          units: [{ content: "function foo() {}", symbol: { kind: "function", name: "foo", qualifiedName: "acme/repo:main:src/a.ts#foo", localCalls: [] } }],
          imports: [],
        })),
      };
      const useCase = new IndexDocument({
        chunker: new DefaultChunker(wordCountTokenizer, { code: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
        enricher,
        embedder: fakeEmbedder(),
        tenantResolver: fakeTenantResolver(),
        documentStore: fakeDocumentStore(),
        graphStore,
        containerIndexingPolicyResolver: { resolve: vi.fn(async () => { throw new Error("read blip"); }) },
        codeParser,
        codeAnalysisConfig: { ingestTimeoutMicros: 500_000 },
      });
      await useCase.execute(makeInput({ source: "code", format: "code", content: "function foo() {}", metadata: { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" } }));

      expect(enricher.enrichChunk).not.toHaveBeenCalled();
      expect(enricher.extractPropositions).not.toHaveBeenCalled();
      expect(enricher.extractEntities).not.toHaveBeenCalled();
      expect(graphStore.upsertEntities).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it("reports reason=fail_closed when the policy could not be resolved", async () => {
    const skipped: Array<{ layer: string; reason: string }> = [];
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const useCase = new IndexDocument({
        chunker: new DefaultChunker(wordCountTokenizer, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } }),
        enricher: succeedingEnricher({ summary: "s", intent: "i", questions: [] }),
        embedder: fakeEmbedder(),
        tenantResolver: fakeTenantResolver(),
        documentStore: fakeDocumentStore(),
        graphStore: fakeGraphStore(),
        containerIndexingPolicyResolver: { resolve: vi.fn(async () => { throw new Error("down"); }) },
        onLlmSkipped: (e) => skipped.push(e),
      });
      await useCase.execute(makeInput());
      expect(skipped.map((e) => e.reason)).toEqual(["fail_closed", "fail_closed", "fail_closed"]);
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });
});
