// lexlegis law: ingest idempotence + order independence of indexing's IndexDocument
// (docs/specs/spec-indexing.md; architecture rule 12 "redelivery is harmless").
// Real IndexDocument + DefaultChunker; fakes only at ports (Embedder, Enricher, TenantResolver,
// ContainerIndexingPolicyResolver, GraphStore, DocumentStore). The fake DocumentStore restates the
// port contract: writeDocument upserts the row on (tenant, source, sourceID) and REPLACES its chunks.
// Model: live = last ingested input per (source, sourceID). Oracle: a FRESH world that ingests each live
// input exactly once, in a different (reversed) order, must hold the same state as the real world, which
// ingested some documents twice back to back. State is compared with generated ids normalised away.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { DefaultChunker } from "../packages/indexing/src/domain/chunking/default-chunker.ts";
import { resolveEffectivePolicy, sourcePolicyDefault } from "../packages/indexing/src/domain/container-indexing-policy.ts";
import type { DocumentWrite, IndexDocumentInput } from "../packages/indexing/src/domain/dtos.ts";
import type { DocumentStore } from "../packages/indexing/src/domain/ports.ts";
import { IndexDocument } from "../packages/indexing/src/app/index-document.ts";

const TENANTS = ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"] as const;
const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
const SOURCES = ["confluence", "slack"] as const;
const DOCS = ["a", "b", "c"] as const;

const tokenizer = { countTokens: (t: string) => t.split(/\s+/).filter((w) => w !== "").length };

/** Deterministic content: version v has v+1 paragraphs, so chunk counts shrink and grow between versions. */
const contentOf = (doc: string, v: number): string =>
  Array.from({ length: v + 1 }, (_, i) => `${doc} v${v} paragraph ${i} alpha beta gamma delta`).join("\n\n");

const inputOf = (tenantId: string, source: string, doc: string, v: number): IndexDocumentInput => ({
  tenantId,
  source,
  sourceID: doc,
  sourceUrl: `https://example.com/${source}/${doc}`,
  title: `${doc}-title`,
  content: contentOf(doc, v),
  format: "plaintext",
  assertedAt: "2026-01-01T00:00:00Z",
  metadata: { v },
  contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: LEVELS[v]! },
});

class World {
  readonly docs = new Map<string, DocumentWrite>();
  private n = 0;
  readonly useCase: IndexDocument;

  constructor() {
    const self = this;
    const documentStore = {
      async writeDocument(tenant: string, doc: DocumentWrite) {
        self.docs.set(`${tenant}|${doc.source}|${doc.sourceID}`, structuredClone(doc)); // upsert: row and chunks replaced
        return { documentId: `${tenant}|${doc.source}|${doc.sourceID}`, chunksIndexed: doc.chunks.length, rowVersion: "r" };
      },
      async deleteDocument() {},
      async listDocumentRefs() { return []; },
      async getStoredDocument() { return null; },
      async getSummariesByIds() { return []; },
      async listCodeContainerFiles() { return []; },
      async listCodeContainers() { return []; },
      async getCodeLanguageDistribution() { return []; },
      async listCodeContainerManifestFiles() { return []; },
    } as unknown as DocumentStore;
    this.useCase = new IndexDocument({
      chunker: new DefaultChunker(tokenizer, { plaintext: { targetTokens: 12, prefixReserveTokens: 0, overlapTokens: 0 } }),
      enricher: {
        enrichChunk: async (c: string) => ({ summary: `sum:${c.length}`, intent: "i", questions: [`q:${c.slice(0, 8)}`] }),
        extractPropositions: async () => [],
        summarizeCluster: async () => "",
        extractEntities: async () => ({ entities: [], relationships: [] }),
        summarizeCommunity: async () => "",
      } as never,
      embedder: { embed: async (t: string) => [t.length, 1, 2], dimensions: 3, model: "fake" },
      tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) } as never,
      documentStore,
      graphStore: { upsertEntities: async () => {}, detectCommunities: async () => [], traverse: async () => [] } as never,
      containerIndexingPolicyResolver: {
        resolve: async (req) => resolveEffectivePolicy({ tenant: { layer2Enabled: true, layer4Enabled: true, llmEnrichment: true }, sourceDefault: sourcePolicyDefault(req.source, req.language) }),
      },
      generateChunkId: () => `cid-${self.n++}`,
    });
  }

  /** Stable projection: generated ids normalised, keys sorted. */
  snapshot(): string {
    return JSON.stringify([...this.docs.entries()].sort(([x], [y]) => (x < y ? -1 : 1))).replace(/cid-\d+/g, "ID");
  }
}

class ReingestIdempotenceLaw extends Law {
  real = new World();
  live = new Map<string, IndexDocumentInput>();

  given() {
    this.real = new World();
    this.live = new Map();
  }

  override runs() {
    return 100;
  }

  actions() {
    const arg = { tenant: Gen.choice([...TENANTS]), source: Gen.choice([...SOURCES]), doc: Gen.choice([...DOCS]), v: Gen.int(0, 3) };
    const ingest = async (tenant: string, source: string, doc: string, v: number, times: number) => {
      const input = inputOf(tenant, source, doc, v);
      for (let i = 0; i < times; i++) await this.real.useCase.execute(input);
      this.live.set(`${tenant}|${source}|${doc}`, input);
    };
    return [
      action("ingest", arg, ({ tenant, source, doc, v }) => ingest(tenant, source, doc, v, 1)),
      action("ingestTwice", arg, ({ tenant, source, doc, v }) => ingest(tenant, source, doc, v, 2)),
      action("reingestCurrent", { tenant: Gen.choice([...TENANTS]), source: Gen.choice([...SOURCES]), doc: Gen.choice([...DOCS]) }, async ({ tenant, source, doc }) => {
        const cur = this.live.get(`${tenant}|${source}|${doc}`);
        if (cur) await this.real.useCase.execute(cur);
      }),
    ];
  }

  async check(c: C) {
    const fresh = new World();
    for (const input of [...this.live.values()].reverse()) await fresh.useCase.execute(input);
    c.verify([...this.real.docs.keys()].sort().join() === [...this.live.keys()].sort().join(), "stored document set differs from the live set");
    c.verify(this.real.snapshot() === fresh.snapshot(), "re-ingested/ordered state differs from a single in-reverse-order ingest of the same final inputs");
  }
}

lawTest(() => new ReingestIdempotenceLaw());
