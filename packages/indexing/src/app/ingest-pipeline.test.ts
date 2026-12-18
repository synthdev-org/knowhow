// Unit tests for buildDocumentWrite's Layer 2 (propositions) addition
// (plan-phase-5.md "Layer 2 — Propositions" testing requirements). Layer 1's
// own behavior is already covered indirectly via index-document.test.ts /
// reindex-document.test.ts, which both call through this same module — these
// tests focus on the NEW proposition-building logic this stage adds.

import type { CodeFileAnalysis, CodeParser, DeclaredSymbol } from "@knowhow/code-analysis";
import type { ChunkEnrichment, EntityExtraction, Enricher, ExtractedProposition } from "@knowhow/enrichment";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Chunk, ChunkWrite, ContextDefaults, Document, FactContextWrite } from "../domain/dtos.js";
import type { EnrichmentLayerDefaults } from "../domain/enrichment-layer-defaults.js";
import type { Chunker } from "../domain/ports.js";
import {
  buildDocumentWrite,
  buildEntityExtractionWrite,
  computeCodeAnalysis,
  emitLlmSkips,
  llmSkippedLayers,
  logCodeAnalysisBranch,
  shouldExtractEntities,
  stampBlockReason,
  type IngestPipelineDeps,
} from "./ingest-pipeline.js";

// Today's always-on default — used by every pre-existing test in this file
// (they exercise Layer 2's OWN behavior, not the gating this stage adds; the
// dedicated "enrichment layer config gating" describe block below covers
// layer2Enabled: false).
const ALWAYS_ON: EnrichmentLayerDefaults = { layer2Enabled: true, layer4Enabled: true };

const ENRICHMENT: ChunkEnrichment = { summary: "s", intent: "i", questions: ["q?"] };

function fakeChunker(chunks: Chunk[]): Chunker {
  return { chunk: vi.fn(() => chunks) };
}

function fakeEmbedder(vectorFor: (text: string) => number[] = () => [0.1, 0.2, 0.3]) {
  return {
    embed: vi.fn(async (text: string) => vectorFor(text)),
    dimensions: 3,
    model: "fake-embedder-v1",
  };
}

function fakeEnricher(opts: {
  enrichChunk?: (content: string, tenantID: string) => Promise<ChunkEnrichment>;
  extractPropositions?: (content: string, tenantID: string) => Promise<ExtractedProposition[]>;
  extractEntities?: (content: string, tenantID: string) => Promise<EntityExtraction>;
}): Enricher {
  return {
    enrichChunk: vi.fn(opts.enrichChunk ?? (async () => ENRICHMENT)),
    extractPropositions: vi.fn(opts.extractPropositions ?? (async () => [])),
    summarizeCluster: vi.fn(),
    extractEntities: vi.fn(opts.extractEntities ?? (async () => ({ entities: [], relationships: [] }))),
    summarizeCommunity: vi.fn(),
  } as unknown as Enricher;
}

const DOCUMENT: Document = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  source: "confluence",
  sourceID: "page-1",
  sourceUrl: null,
  title: "A title",
  content: "full document content",
  format: "plaintext",
  assertedAt: "2026-01-01T00:00:00Z",
  metadata: {},
};

const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

const ONE_CHUNK: Chunk[] = [{ content: "chunk content", chunkIndex: 0, tokenCount: 5 }];

function makeDeps(overrides: Partial<IngestPipelineDeps> = {}): IngestPipelineDeps {
  let idCounter = 0;
  return {
    chunker: overrides.chunker ?? fakeChunker(ONE_CHUNK),
    enricher: overrides.enricher ?? fakeEnricher({}),
    embedder: overrides.embedder ?? fakeEmbedder(),
    generateChunkId: overrides.generateChunkId ?? (() => `id-${idCounter++}`),
  };
}

describe("buildDocumentWrite — Layer 2 propositions", () => {
  it("calls extractPropositions with the chunk's content and the document's tenantId", async () => {
    const enricher = fakeEnricher({});
    await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(enricher.extractPropositions).toHaveBeenCalledWith("chunk content", DOCUMENT.tenantId);
  });

  it("attaches an empty propositions array to the chunk when extraction returns none", async () => {
    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps(), ALWAYS_ON);

    expect(write.chunks[0]!.propositions).toEqual([]);
  });

  it("embeds each proposition's own content (not prefixed), separately from the chunk embedding", async () => {
    const embedder = fakeEmbedder((text) => (text === "A proposition." ? [9, 9, 9] : [1, 1, 1]));
    const enricher = fakeEnricher({
      extractPropositions: async () => [{ content: "A proposition.", context: { epistemicStatus: "stated" } }],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ embedder, enricher }), ALWAYS_ON);

    const [proposition] = write.chunks[0]!.propositions;
    expect(proposition!.content).toBe("A proposition.");
    expect(proposition!.embedding).toEqual([9, 9, 9]);
    expect(proposition!.embeddingModel).toBe("fake-embedder-v1");
    expect(embedder.embed).toHaveBeenCalledWith("A proposition.");
  });

  it("generates a fresh app-side id for each proposition, distinct from chunk ids", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [
        { content: "First.", context: { epistemicStatus: "stated" } },
        { content: "Second.", context: { epistemicStatus: "stated" } },
      ],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    const [chunk] = write.chunks;
    const propositionIds = chunk!.propositions.map((p) => p.id);
    expect(new Set([chunk!.id, ...propositionIds]).size).toBe(3); // chunk id + 2 distinct proposition ids
  });

  it("derives each proposition's factContext from the chunk's own row plus its ExtractedContext overlay", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [
        {
          content: "Scoped to mobile only.",
          context: { epistemicStatus: "decided", scopes: ["project:mobile"], sensitivity: "restricted" },
        },
      ],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    const [proposition] = write.chunks[0]!.propositions;
    expect(proposition!.factContext).toMatchObject({
      scopes: ["project:mobile"],
      scopeSource: "explicit",
      epistemicStatus: "decided",
      sensitivity: "restricted", // narrower than the chunk's inherited 'internal'
      assertedAt: DOCUMENT.assertedAt, // inherited, never overlaid
      trustTier: CONTEXT_DEFAULTS.trustTier, // inherited, never overlaid
    });
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4).
  it("carries the extraction's components onto the proposition's factContext, falling back to the chunk's own [] when omitted", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [
        { content: "Auth-scoped fact.", context: { epistemicStatus: "stated", components: ["auth", "billing"] } },
        { content: "No components signal.", context: { epistemicStatus: "stated" } },
      ],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    const [withComponents, withoutComponents] = write.chunks[0]!.propositions;
    expect(withComponents!.factContext.components).toEqual(["auth", "billing"]);
    expect(withoutComponents!.factContext.components).toEqual([]);
  });

  it("carries supersedesRef through onto the PropositionWrite when the extraction emits one", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [
        {
          content: "Replaces the old policy.",
          context: { epistemicStatus: "stated", supersedesRef: "the December 2025 policy" },
        },
      ],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(write.chunks[0]!.propositions[0]!.supersedesRef).toBe("the December 2025 policy");
  });

  it("omits supersedesRef from the PropositionWrite when the extraction emits none", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [{ content: "A plain fact.", context: { epistemicStatus: "stated" } }],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(write.chunks[0]!.propositions[0]!).not.toHaveProperty("supersedesRef");
  });

  it("degrades to an empty propositions array (never fails the whole ingest) when extractPropositions throws", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => {
        throw new Error("llm unavailable");
      },
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(write.chunks[0]!.propositions).toEqual([]);
    // The chunk itself is still fully written — Layer 2 failure never blocks Layer 1/chunk indexing.
    expect(write.chunks[0]!.content).toBe("chunk content");
  });

  it("still indexes the chunk's own embedding/metadata normally when propositions degrade", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => {
        throw new Error("llm unavailable");
      },
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(write.chunks[0]!.metadata).toEqual({ summary: "s", intent: "i", questions: ["q?"] });
  });
});

// buildEntityExtractionWrite — Layer 4 (plan-phase-5.md "Layer 4 — GraphRAG";
// this stage's task brief "indexing/'s WRITE PATH ONLY").

const CHUNK_FACT_CONTEXT: FactContextWrite = {
  scopes: ["global"],
  scopeSource: "inherited",
  assertedAt: "2026-01-01T00:00:00Z",
  trustTier: 2,
  sensitivity: "internal",
  epistemicStatus: "stated",
  components: [],
};

function baseChunkWrite(overrides: Partial<ChunkWrite> = {}): ChunkWrite {
  return {
    id: "chunk-1",
    content: "chunk content",
    chunkIndex: 0,
    tokenCount: 5,
    metadata: {},
    embedding: [0.1, 0.2, 0.3],
    embeddingModel: "fake-embedder-v1",
    factContext: CHUNK_FACT_CONTEXT,
    propositions: [],
    ...overrides,
  };
}

describe("buildEntityExtractionWrite", () => {
  it("calls extractEntities with the chunk's content and the document's tenantId", async () => {
    const enricher = fakeEnricher({});

    await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(enricher.extractEntities).toHaveBeenCalledWith("chunk content", DOCUMENT.tenantId);
  });

  it("returns empty entities/relationships when extraction finds none", async () => {
    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps());

    expect(write).toEqual({ entities: [], relationships: [] });
  });

  it("carries entities/relationships through with the relationship's factContext derived from the chunk row plus its ExtractedContext overlay", async () => {
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [{ type: "service", name: "billing-api" }, { type: "service", name: "payments-api" }],
        relationships: [
          {
            fromEntity: { type: "service", name: "billing-api" },
            toEntity: { type: "service", name: "payments-api" },
            rel: "calls",
            context: { epistemicStatus: "decided", scopes: ["project:mobile"], sensitivity: "restricted" },
          },
        ],
      }),
    });

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(write.entities).toEqual([
      { type: "service", name: "billing-api" },
      { type: "service", name: "payments-api" },
    ]);
    expect(write.relationships).toHaveLength(1);
    expect(write.relationships[0]).toMatchObject({
      fromEntity: { type: "service", name: "billing-api" },
      toEntity: { type: "service", name: "payments-api" },
      rel: "calls",
      factContext: {
        scopes: ["project:mobile"],
        scopeSource: "explicit",
        epistemicStatus: "decided",
        sensitivity: "restricted", // narrower than the chunk's inherited 'internal'
        assertedAt: CHUNK_FACT_CONTEXT.assertedAt, // inherited, never overlaid
        trustTier: CHUNK_FACT_CONTEXT.trustTier, // inherited, never overlaid
      },
    });
  });

  it("does not narrow-widen: extracted 'public' sensitivity on an 'internal' chunk stays 'internal'", async () => {
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [],
        relationships: [
          {
            fromEntity: { type: "service", name: "a" },
            toEntity: { type: "service", name: "b" },
            rel: "calls",
            context: { epistemicStatus: "stated", sensitivity: "public" },
          },
        ],
      }),
    });

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(write.relationships[0]!.factContext.sensitivity).toBe("internal");
  });

  it("carries supersedesRef through onto the relationship when the extraction emits one", async () => {
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [],
        relationships: [
          {
            fromEntity: { type: "service", name: "a" },
            toEntity: { type: "service", name: "b" },
            rel: "calls",
            context: { epistemicStatus: "stated", supersedesRef: "the old integration doc" },
          },
        ],
      }),
    });

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(write.relationships[0]!.supersedesRef).toBe("the old integration doc");
  });

  it("omits supersedesRef from the relationship when the extraction emits none", async () => {
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [],
        relationships: [
          {
            fromEntity: { type: "service", name: "a" },
            toEntity: { type: "service", name: "b" },
            rel: "calls",
            context: { epistemicStatus: "stated" },
          },
        ],
      }),
    });

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(write.relationships[0]!).not.toHaveProperty("supersedesRef");
  });

  it("dedupes an entity mentioned by more than one chunk, keyed by (type, name)", async () => {
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [{ type: "service", name: "shared-entity" }],
        relationships: [],
      }),
    });
    const chunks = [baseChunkWrite({ id: "chunk-1" }), baseChunkWrite({ id: "chunk-2" })];

    const write = await buildEntityExtractionWrite(chunks, DOCUMENT, makeDeps({ enricher }));

    expect(write.entities).toEqual([{ type: "service", name: "shared-entity" }]);
    expect(enricher.extractEntities).toHaveBeenCalledTimes(2);
  });

  it("keeps two entities with the same name but different types distinct", async () => {
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [
          { type: "service", name: "billing" },
          { type: "concept", name: "billing" },
        ],
        relationships: [],
      }),
    });

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(write.entities).toEqual([
      { type: "service", name: "billing" },
      { type: "concept", name: "billing" },
    ]);
  });

  it("registers a relationship's fromEntity/toEntity into the aggregate entities even when the chunk's own entities[] omitted them", async () => {
    // Root-cause regression test for UnresolvableEntityReferenceError
    // (age-graph-store.ts): a model response can assert a relationship
    // whose endpoint it never separately echoed into "entities" — the
    // aggregate entity set must still contain it, or GraphStore.upsertEntities
    // has no row to resolve the edge against.
    const enricher = fakeEnricher({
      extractEntities: async () => ({
        entities: [{ type: "concept", name: "event-purchase movement" }],
        relationships: [
          {
            fromEntity: { type: "concept", name: "event-purchase movement" },
            toEntity: { type: "concept", name: "commercial team" },
            rel: "reviewed_by",
            context: { epistemicStatus: "stated" },
          },
        ],
      }),
    });

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }));

    expect(write.entities).toEqual(
      expect.arrayContaining([
        { type: "concept", name: "event-purchase movement" },
        { type: "concept", name: "commercial team" },
      ]),
    );
    expect(write.entities).toHaveLength(2);
  });

  it("registers a relationship's endpoint into the aggregate entities even when a DIFFERENT chunk's extraction (which would have listed it) degrades", async () => {
    // The other half of the same root cause: per-chunk degrade-on-failure
    // (below) can drop the one chunk that would have listed an entity while
    // a different, successful chunk's relationship still names it.
    let call = 0;
    const enricher = fakeEnricher({
      extractEntities: async () => {
        call++;
        if (call === 1) throw new Error("llm unavailable");
        return {
          entities: [],
          relationships: [
            {
              fromEntity: { type: "symbol", name: "extend_booking" },
              toEntity: { type: "symbol", name: "cancel_booking" },
              rel: "calls",
              context: { epistemicStatus: "stated" },
            },
          ],
        };
      },
    });
    const chunks = [baseChunkWrite({ id: "chunk-1" }), baseChunkWrite({ id: "chunk-2" })];

    const write = await buildEntityExtractionWrite(chunks, DOCUMENT, makeDeps({ enricher }));

    expect(write.entities).toEqual(
      expect.arrayContaining([
        { type: "symbol", name: "extend_booking" },
        { type: "symbol", name: "cancel_booking" },
      ]),
    );
  });

  it("degrades to contributing nothing for a chunk whose extractEntities call throws, without affecting other chunks", async () => {
    let call = 0;
    const enricher = fakeEnricher({
      extractEntities: async () => {
        call++;
        if (call === 1) throw new Error("llm unavailable");
        return {
          entities: [{ type: "service", name: "surviving-entity" }],
          relationships: [],
        };
      },
    });
    const chunks = [baseChunkWrite({ id: "chunk-1" }), baseChunkWrite({ id: "chunk-2" })];

    const write = await buildEntityExtractionWrite(chunks, DOCUMENT, makeDeps({ enricher }));

    expect(write.entities).toEqual([{ type: "service", name: "surviving-entity" }]);
  });
});

// buildEntityExtractionWrite's STATIC path (docs/plans/plan-code-ast-
// analysis.md Phase 3, "Intra-file entity/relationship extraction") — built
// directly from a fixture CodeFileAnalysis, never touching deps.enricher.
describe("buildEntityExtractionWrite — static AST path (docs/plans/plan-code-ast-analysis.md Phase 3)", () => {
  const FOO_SYMBOL: DeclaredSymbol = {
    kind: "function",
    name: "foo",
    qualifiedName: "acme/repo:main:src/a.ts#foo",
    localCalls: ["bar", "unknownFn"],
  };
  const BAR_SYMBOL: DeclaredSymbol = {
    kind: "function",
    name: "bar",
    qualifiedName: "acme/repo:main:src/a.ts#bar",
    localCalls: [],
  };
  const CODE_ANALYSIS: CodeFileAnalysis = {
    units: [
      { content: "function foo() { bar(); unknownFn(); }", symbol: FOO_SYMBOL },
      { content: "function bar() {}", symbol: BAR_SYMBOL },
    ],
    imports: [],
  };

  it("never calls deps.enricher.extractEntities (zero LLM calls)", async () => {
    const enricher = fakeEnricher({});

    await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps({ enricher }), CODE_ANALYSIS);

    expect(enricher.extractEntities).not.toHaveBeenCalled();
  });

  it("builds one entities row per DeclaredSymbol plus one anchoring file entity, each carrying metadata.sourceSensitivity", async () => {
    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), CODE_ANALYSIS);

    expect(write.entities).toEqual([
      { type: "file", name: "acme/repo:main:src/a.ts", metadata: { sourceSensitivity: "internal" } },
      { type: "symbol", name: "acme/repo:main:src/a.ts#foo", metadata: { sourceSensitivity: "internal" } },
      { type: "symbol", name: "acme/repo:main:src/a.ts#bar", metadata: { sourceSensitivity: "internal" } },
    ]);
  });

  it("gives every declared symbol a defined_in edge to its file entity, explicitly asserted as part of the expected shape", async () => {
    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), CODE_ANALYSIS);

    const fileEntity = { type: "file", name: "acme/repo:main:src/a.ts", metadata: { sourceSensitivity: "internal" } };
    const definedInEdges = write.relationships.filter((r) => r.rel === "defined_in");
    expect(definedInEdges).toEqual([
      {
        fromEntity: { type: "symbol", name: "acme/repo:main:src/a.ts#foo", metadata: { sourceSensitivity: "internal" } },
        toEntity: fileEntity,
        rel: "defined_in",
        factContext: { ...CHUNK_FACT_CONTEXT, epistemicStatus: "stated" },
      },
      {
        fromEntity: { type: "symbol", name: "acme/repo:main:src/a.ts#bar", metadata: { sourceSensitivity: "internal" } },
        toEntity: fileEntity,
        rel: "defined_in",
        factContext: { ...CHUNK_FACT_CONTEXT, epistemicStatus: "stated" },
      },
    ]);
  });

  it("builds a calls edge for a localCalls entry resolved to another declared symbol, and drops an unresolved one", async () => {
    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), CODE_ANALYSIS);

    const callsEdges = write.relationships.filter((r) => r.rel === "calls");
    // "bar" resolves (a declared symbol in this file); "unknownFn" does not
    // and is silently dropped, never guessed at — exactly one calls edge.
    expect(callsEdges).toEqual([
      {
        fromEntity: { type: "symbol", name: "acme/repo:main:src/a.ts#foo", metadata: { sourceSensitivity: "internal" } },
        toEntity: { type: "symbol", name: "acme/repo:main:src/a.ts#bar", metadata: { sourceSensitivity: "internal" } },
        rel: "calls",
        factContext: { ...CHUNK_FACT_CONTEXT, epistemicStatus: "stated" },
      },
    ]);
  });

  it("produces the exact expected entities/relationships shape end to end for the fixture CodeFileAnalysis", async () => {
    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), CODE_ANALYSIS);

    const fileEntity = { type: "file", name: "acme/repo:main:src/a.ts", metadata: { sourceSensitivity: "internal" } };
    const fooEntity = { type: "symbol", name: "acme/repo:main:src/a.ts#foo", metadata: { sourceSensitivity: "internal" } };
    const barEntity = { type: "symbol", name: "acme/repo:main:src/a.ts#bar", metadata: { sourceSensitivity: "internal" } };
    const relFactContext = { ...CHUNK_FACT_CONTEXT, epistemicStatus: "stated" };

    expect(write).toEqual({
      entities: [fileEntity, fooEntity, barEntity],
      relationships: [
        { fromEntity: fooEntity, toEntity: fileEntity, rel: "defined_in", factContext: relFactContext },
        { fromEntity: fooEntity, toEntity: barEntity, rel: "calls", factContext: relFactContext },
        { fromEntity: barEntity, toEntity: fileEntity, rel: "defined_in", factContext: relFactContext },
      ],
    });
  });

  it("collision-avoidance: two same-named symbols in different documents (different repo/branch/path) produce different entities.name", async () => {
    const otherDocSymbol: DeclaredSymbol = {
      kind: "function",
      name: "foo", // same bare name as FOO_SYMBOL above
      qualifiedName: "other/repo:main:src/b.ts#foo",
      localCalls: [],
    };
    const otherCodeAnalysis: CodeFileAnalysis = {
      units: [{ content: "function foo() {}", symbol: otherDocSymbol }],
      imports: [],
    };

    const writeA = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), CODE_ANALYSIS);
    const writeB = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), otherCodeAnalysis);

    const fooEntityNameA = writeA.entities.find((e) => e.type === "symbol" && e.name.endsWith("#foo"))!.name;
    const fooEntityNameB = writeB.entities.find((e) => e.type === "symbol" && e.name.endsWith("#foo"))!.name;

    expect(fooEntityNameA).not.toEqual(fooEntityNameB);
    expect(fooEntityNameA).toBe("acme/repo:main:src/a.ts#foo");
    expect(fooEntityNameB).toBe("other/repo:main:src/b.ts#foo");
  });

  it("returns empty entities/relationships when the CodeFileAnalysis has no declared symbols (imports-only file — nothing to anchor a file entity to)", async () => {
    const codeAnalysis: CodeFileAnalysis = { units: [{ content: "import { x } from './y';" }], imports: [] };

    const write = await buildEntityExtractionWrite([baseChunkWrite()], DOCUMENT, makeDeps(), codeAnalysis);

    expect(write).toEqual({ entities: [], relationships: [] });
  });
});

// Failure logging (architecture.md rule 12: cross-module port-call failures
// must be handled explicitly, not silently swallowed) — same class of fix as
// connectors/runtime's RunDueSyncs (commit cf514b4). Purely additive: proves
// each degrade path both logs AND still degrades exactly as before.
describe("ingest-pipeline — enrichment-failure logging", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("logs enrichChunk's failure with tenant/document/chunk identifiers, the layer name, and the error — and still degrades to raw-content embedding", async () => {
    const enrichError = new Error("enrichChunk boom");
    const enricher = fakeEnricher({
      enrichChunk: async () => {
        throw enrichError;
      },
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "indexing: enrichChunk enrichment failed",
      expect.objectContaining({
        tenantId: DOCUMENT.tenantId,
        documentId: DOCUMENT.sourceID,
        chunkId: write.chunks[0]!.id,
        layer: "enrichChunk",
        error: expect.objectContaining({ message: "enrichChunk boom" }),
      }),
    );

    // Exactly these fields — no request/response body content, headers, or anything else.
    const loggedFields = consoleErrorSpy.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(loggedFields).sort()).toEqual(["chunkId", "documentId", "error", "layer", "tenantId"].sort());

    // Degrade behavior unchanged: chunk is still written, with raw content
    // embedded and empty prefix metadata.
    expect(write.chunks[0]!.content).toBe("chunk content");
    expect(write.chunks[0]!.metadata).toEqual({});
  });

  it("logs extractPropositions' failure with tenant/document/chunk identifiers, the layer name, and the error — and still degrades to []", async () => {
    const extractError = new Error("extractPropositions boom");
    const enricher = fakeEnricher({
      extractPropositions: async () => {
        throw extractError;
      },
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "indexing: extractPropositions enrichment failed",
      expect.objectContaining({
        tenantId: DOCUMENT.tenantId,
        documentId: DOCUMENT.sourceID,
        chunkId: write.chunks[0]!.id,
        layer: "extractPropositions",
        error: expect.objectContaining({ message: "extractPropositions boom" }),
      }),
    );

    const loggedFields = consoleErrorSpy.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(loggedFields).sort()).toEqual(["chunkId", "documentId", "error", "layer", "tenantId"].sort());

    // Degrade behavior unchanged: propositions is [], chunk itself unaffected.
    expect(write.chunks[0]!.propositions).toEqual([]);
    expect(write.chunks[0]!.content).toBe("chunk content");
  });

  it("logs extractEntities' failure with tenant/document/chunk identifiers, the layer name, and the error — and still contributes nothing for that chunk without affecting others", async () => {
    const extractError = new Error("extractEntities boom");
    let call = 0;
    const enricher = fakeEnricher({
      extractEntities: async () => {
        call++;
        if (call === 1) throw extractError;
        return { entities: [{ type: "service", name: "surviving-entity" }], relationships: [] };
      },
    });
    const chunks = [baseChunkWrite({ id: "chunk-1" }), baseChunkWrite({ id: "chunk-2" })];

    const write = await buildEntityExtractionWrite(chunks, DOCUMENT, makeDeps({ enricher }));

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "indexing: extractEntities enrichment failed",
      expect.objectContaining({
        tenantId: DOCUMENT.tenantId,
        documentId: DOCUMENT.sourceID,
        chunkId: "chunk-1",
        layer: "extractEntities",
        error: expect.objectContaining({ message: "extractEntities boom" }),
      }),
    );

    const loggedFields = consoleErrorSpy.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(loggedFields).sort()).toEqual(["chunkId", "documentId", "error", "layer", "tenantId"].sort());

    // Degrade behavior unchanged: the failing chunk contributes nothing, the
    // other chunk's entities still come through.
    expect(write.entities).toEqual([{ type: "service", name: "surviving-entity" }]);
  });

  // Regression: an error thrown by the provider layer (e.g. llm-provider/'s
  // MalformedJsonError) can carry extra own-enumerable fields beyond
  // name/message — a `rawText` snapshot of the model's raw output, which can
  // echo back tenant document content. console.error/util.inspect prints
  // those extra fields for any Error instance handed to it directly, so
  // logEnrichmentFailure must never log the error object verbatim.
  it("never logs an error's own-enumerable fields beyond name/message, even when the thrown error carries extra content-bearing fields", async () => {
    class FakeMalformedJsonError extends Error {
      constructor(
        message: string,
        readonly rawText: string,
      ) {
        super(message);
        this.name = "FakeMalformedJsonError";
      }
    }
    const enrichError = new FakeMalformedJsonError("failed to parse model output as JSON", "SECRET-TENANT-DOCUMENT-CONTENT");
    const enricher = fakeEnricher({
      enrichChunk: async () => {
        throw enrichError;
      },
    });

    await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    const loggedFields = consoleErrorSpy.mock.calls[0]![1] as Record<string, unknown>;
    expect(loggedFields.error).toEqual({ name: "FakeMalformedJsonError", message: "failed to parse model output as JSON" });
    expect(JSON.stringify(loggedFields)).not.toContain("SECRET-TENANT-DOCUMENT-CONTENT");
  });
});

// Layer 2 gating (docs/plans/plan-improve-code-indexing.md Phase 5): when
// layerConfig.layer2Enabled is false, buildPropositionWrites — and therefore
// Enricher.extractPropositions — must NEVER be called at all (not
// called-then-discarded). This is a legitimate spy-call assertion per
// rule-testing rule 2: "the call never happens at all" is the actual
// contract under test here, not an implementation detail.
describe("buildDocumentWrite — Layer 2 gating (layerConfig.layer2Enabled)", () => {
  it("never calls extractPropositions and attaches an empty propositions array when layer2Enabled is false", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [{ content: "should never be reached", context: { epistemicStatus: "stated" } }],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), {
      layer2Enabled: false,
      layer4Enabled: true,
    });

    expect(enricher.extractPropositions).not.toHaveBeenCalled();
    expect(write.chunks[0]!.propositions).toEqual([]);
  });

  it("still calls extractPropositions when layer2Enabled is true (regression — unchanged behavior)", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [{ content: "A fact.", context: { epistemicStatus: "stated" } }],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }), ALWAYS_ON);

    expect(enricher.extractPropositions).toHaveBeenCalled();
    expect(write.chunks[0]!.propositions).toHaveLength(1);
  });
});

// docs/plans/plan-extend-graph.md Phase 3 — closes the cross-file-resolution
// timing/observability gap's ingest-pipeline half: `computeCodeAnalysis`
// measures `codeParser.parseFile` specifically with an injected clock
// (rule-testing rule 6 — no real clock in a unit test), and
// `logCodeAnalysisBranch` threads that value through to its log line.
describe("computeCodeAnalysis — durationMs", () => {
  const CODE_DOCUMENT: Document = {
    ...DOCUMENT,
    format: "code",
    metadata: { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" },
  };

  function fakeCodeParser(analysis: CodeFileAnalysis | null): CodeParser {
    return {
      supports: () => true,
      parseFile: vi.fn(() => analysis),
    };
  }

  /** Returns `startedAt` on its first call, `finishedAt` on every call after — mirrors
   *  `resolve-cross-file-edges.test.ts`'s own fixed-clock convention but advances once, since
   *  `computeCodeAnalysis` calls `now()` exactly twice (around `parseFile` only) when a parse is
   *  actually attempted. */
  function fakeAdvancingClock(startedAt: string, finishedAt: string): () => Date {
    let calls = 0;
    return () => {
      calls += 1;
      return new Date(calls === 1 ? startedAt : finishedAt);
    };
  }

  it("computes durationMs from the injected clock around codeParser.parseFile specifically, given a successful parse", () => {
    const codeParser = fakeCodeParser({ units: [], imports: [] });
    const now = fakeAdvancingClock("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.150Z");

    const { codeAnalysis, durationMs } = computeCodeAnalysis(CODE_DOCUMENT, codeParser, undefined, now);

    expect(codeAnalysis).not.toBeNull();
    expect(durationMs).toBe(150);
    expect(codeParser.parseFile).toHaveBeenCalledTimes(1);
  });

  it("still computes durationMs when parseFile itself returns null (a real parse failure, not a skipped attempt)", () => {
    const codeParser = fakeCodeParser(null);
    const now = fakeAdvancingClock("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.075Z");

    const { codeAnalysis, durationMs } = computeCodeAnalysis(CODE_DOCUMENT, codeParser, undefined, now);

    expect(codeAnalysis).toBeNull();
    expect(durationMs).toBe(75);
  });

  it("returns durationMs: null and never calls the clock when parseFile is never attempted (non-code document)", () => {
    const codeParser = fakeCodeParser({ units: [], imports: [] });
    const now = vi.fn(() => new Date("2026-01-01T00:00:00.000Z"));

    const { codeAnalysis, durationMs } = computeCodeAnalysis(DOCUMENT, codeParser, undefined, now);

    expect(codeAnalysis).toBeNull();
    expect(durationMs).toBeNull();
    expect(codeParser.parseFile).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
  });

  it("returns durationMs: null when the language is unsupported", () => {
    const codeParser: CodeParser = { supports: () => false, parseFile: vi.fn() };
    const now = vi.fn(() => new Date("2026-01-01T00:00:00.000Z"));

    const { codeAnalysis, durationMs } = computeCodeAnalysis(CODE_DOCUMENT, codeParser, undefined, now);

    expect(codeAnalysis).toBeNull();
    expect(durationMs).toBeNull();
    expect(codeParser.parseFile).not.toHaveBeenCalled();
  });
});

describe("logCodeAnalysisBranch — durationMs field", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
  });

  it("includes the caller-supplied durationMs in the logged event", () => {
    logCodeAnalysisBranch(
      "tenant-1",
      "doc-1",
      "code",
      { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" },
      undefined,
      { units: [], imports: [] },
      123,
    );

    expect(infoSpy).toHaveBeenCalledWith("indexing: code-analysis branch", expect.objectContaining({ durationMs: 123 }));
  });

  it("defaults durationMs to null when the caller omits it (regression — existing callers unaffected)", () => {
    logCodeAnalysisBranch(
      "tenant-1",
      "doc-1",
      "code",
      { language: "typescript", path: "src/a.ts", repo: "acme/repo", branch: "main" },
      undefined,
      null,
    );

    expect(infoSpy).toHaveBeenCalledWith("indexing: code-analysis branch", expect.objectContaining({ durationMs: null }));
  });
});

describe("container indexing policy helpers (plan-container-indexing-policy.md Phase 2)", () => {
  const AST = { units: [], imports: [] } as CodeFileAnalysis;
  const ON = { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true, layer2Requested: true, layer4Requested: true };
  const OFF = { llmEnrichment: false, layer2Enabled: false, layer4Enabled: false, layer2Requested: true, layer4Requested: true };

  it("lists no skipped layers while the master switch is on, or when it is absent (legacy default)", () => {
    expect(llmSkippedLayers(ON, null)).toEqual([]);
    expect(llmSkippedLayers({ layer2Enabled: true, layer4Enabled: true }, null)).toEqual([]);
  });

  it("lists entities as skipped only when there is no AST path to keep running", () => {
    expect(llmSkippedLayers(OFF, null)).toEqual(["enrich_chunk", "propositions", "entities"]);
    expect(llmSkippedLayers(OFF, AST)).toEqual(["enrich_chunk", "propositions"]);
  });

  it("counts a layer as skipped only if it would have run without the master switch (Layer 2/4 off by source or tenant config => only enrich_chunk)", () => {
    const bothOff = { ...OFF, layer2Requested: false, layer4Requested: false };
    expect(llmSkippedLayers(bothOff, null)).toEqual(["enrich_chunk"]);
    expect(llmSkippedLayers({ ...OFF, layer2Requested: false }, null)).toEqual(["enrich_chunk", "entities"]);
    expect(llmSkippedLayers({ ...OFF, layer4Requested: false }, null)).toEqual(["enrich_chunk", "propositions"]);
  });

  it("emitLlmSkips reports each skipped layer with the reason, swallows callback errors, and is a no-op when on/undefined", () => {
    const calls: Array<{ layer: string; reason: string }> = [];
    emitLlmSkips((e) => calls.push(e), OFF, null, false);
    expect(calls).toEqual([
      { layer: "enrich_chunk", reason: "policy", tier: "source" },
      { layer: "propositions", reason: "policy", tier: "source" },
      { layer: "entities", reason: "policy", tier: "source" },
    ]);
    const closed: Array<{ reason: string }> = [];
    emitLlmSkips((e) => closed.push(e), OFF, AST, true);
    expect(closed.map((c) => c.reason)).toEqual(["fail_closed", "fail_closed"]);
    const none: unknown[] = [];
    emitLlmSkips((e) => none.push(e), ON, null, false);
    expect(none).toEqual([]);
    expect(() => emitLlmSkips(() => { throw new Error("boom"); }, OFF, null, false)).not.toThrow();
    expect(() => emitLlmSkips(undefined, OFF, null, false)).not.toThrow();
  });

  it.each([
    ["container", "container"],
    ["project", "project"],
    ["tenant", "tenant"],
    ["source-default", "source"],
  ] as const)("emitLlmSkips reports the tier that switched the LLM off (%s -> %s)", (from, tier) => {
    const calls: Array<{ tier: string }> = [];
    emitLlmSkips((e) => calls.push(e), { ...OFF, resolvedFrom: { llmEnrichment: from } }, AST, false);
    expect(calls.map((c) => c.tier)).toEqual([tier, tier]);
  });

  it("extracts entities via the LLM path only when layer4 is enabled, and via the AST path whenever layer 4 was requested", () => {
    expect(shouldExtractEntities(ON, null)).toBe(true);
    expect(shouldExtractEntities(OFF, null)).toBe(false);
    expect(shouldExtractEntities(OFF, AST)).toBe(true);
    expect(shouldExtractEntities({ ...OFF, layer4Requested: false }, AST)).toBe(false);
  });

  it("blocks the dedup stamp with policy_unresolved ahead of every other reason", () => {
    const chunks = { chunks: [] };
    const none = { entities: [], relationships: [] };
    expect(stampBlockReason(chunks, none, true, true)).toBe("policy_unresolved");
    expect(stampBlockReason(chunks, none, true)).toBe("degraded");
    expect(stampBlockReason(chunks, none, false)).toBeNull();
  });

  it("writes the container key and llm_enrichment stamp onto the DocumentWrite", async () => {
    const doc = { ...DOCUMENT, containerKey: "chaptered" };
    const deps: IngestPipelineDeps = { chunker: fakeChunker([]), enricher: {} as Enricher, embedder: fakeEmbedder() };
    const write = await buildDocumentWrite(doc, CONTEXT_DEFAULTS, deps, OFF);
    expect(write).toMatchObject({ containerKey: "chaptered", llmEnrichment: false });
  });
});
