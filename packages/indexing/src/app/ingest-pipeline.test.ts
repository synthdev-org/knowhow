// Unit tests for buildDocumentWrite's Layer 2 (propositions) addition
// (plan-phase-5.md "Layer 2 — Propositions" testing requirements). Layer 1's
// own behavior is already covered indirectly via index-document.test.ts /
// reindex-document.test.ts, which both call through this same module — these
// tests focus on the NEW proposition-building logic this stage adds.

import type { ChunkEnrichment, EntityExtraction, Enricher, ExtractedProposition } from "@knowhow/enrichment";
import { describe, expect, it, vi } from "vitest";

import type { Chunk, ChunkWrite, ContextDefaults, Document, FactContextWrite } from "../domain/dtos.js";
import type { Chunker } from "../domain/ports.js";
import { buildDocumentWrite, buildEntityExtractionWrite, type IngestPipelineDeps } from "./ingest-pipeline.js";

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
  extractPropositions?: (content: string, tenantID: string) => Promise<ExtractedProposition[]>;
  extractEntities?: (content: string, tenantID: string) => Promise<EntityExtraction>;
}): Enricher {
  return {
    enrichChunk: vi.fn(async () => ENRICHMENT),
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
    await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

    expect(enricher.extractPropositions).toHaveBeenCalledWith("chunk content", DOCUMENT.tenantId);
  });

  it("attaches an empty propositions array to the chunk when extraction returns none", async () => {
    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps());

    expect(write.chunks[0]!.propositions).toEqual([]);
  });

  it("embeds each proposition's own content (not prefixed), separately from the chunk embedding", async () => {
    const embedder = fakeEmbedder((text) => (text === "A proposition." ? [9, 9, 9] : [1, 1, 1]));
    const enricher = fakeEnricher({
      extractPropositions: async () => [{ content: "A proposition.", context: { epistemicStatus: "stated" } }],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ embedder, enricher }));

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

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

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

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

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

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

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

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

    expect(write.chunks[0]!.propositions[0]!.supersedesRef).toBe("the December 2025 policy");
  });

  it("omits supersedesRef from the PropositionWrite when the extraction emits none", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => [{ content: "A plain fact.", context: { epistemicStatus: "stated" } }],
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

    expect(write.chunks[0]!.propositions[0]!).not.toHaveProperty("supersedesRef");
  });

  it("degrades to an empty propositions array (never fails the whole ingest) when extractPropositions throws", async () => {
    const enricher = fakeEnricher({
      extractPropositions: async () => {
        throw new Error("llm unavailable");
      },
    });

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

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

    const write = await buildDocumentWrite(DOCUMENT, CONTEXT_DEFAULTS, makeDeps({ enricher }));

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
