// Shared compute-then-persist orchestration used by both IndexDocument and
// ReindexDocument (plan-phase-2.md "Compute-then-persist ordering" — the same
// sequence, over either freshly-fetched or already-stored content). Entirely
// outside any DB transaction (architecture rule 9 — Enricher/Embedder are
// cross-module calls); the caller makes the single `DocumentStore.writeDocument`
// call itself once this returns, so this module has zero DB/adapter dependency.

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";

import type {
  Chunk,
  ChunkWrite,
  ContextDefaults,
  Document,
  DocumentWrite,
  EntityExtractionEntityWrite,
  EntityExtractionRelationshipWrite,
  EntityExtractionWrite,
  FactContextWrite,
  PropositionWrite,
} from "../domain/dtos.js";
import type { EnrichmentLayerDefaults } from "../domain/enrichment-layer-defaults.js";
import { deriveFactContext } from "../domain/fact-context.js";
import type { Chunker } from "../domain/ports.js";
import { assembleEmbeddingPrefix } from "../domain/prefix.js";
import { derivePropositionFactContext } from "../domain/proposition-context.js";

export interface IngestPipelineDeps {
  chunker: Chunker;
  /** Ingest arm — `enrichChunk` (Layer 1), `extractPropositions` (Layer 2), and, additively, `extractEntities` (Layer 4, via `buildEntityExtractionWrite` below) are called this phase. */
  enricher: Enricher;
  embedder: Embedder;
  /** Overridable for deterministic tests; defaults to `crypto.randomUUID`. Reused for both chunk ids and proposition ids — both are just app-generated UUIDs, no domain reason to separate the generators. */
  generateChunkId?: () => string;
}

function defaultGenerateChunkId(): string {
  return crypto.randomUUID();
}

/** Reduces an unknown thrown value to `{ name, message }` only — never the
 * raw error object itself. Some provider errors (e.g. `llm-provider/`'s
 * `MalformedJsonError`) carry additional own-enumerable fields (a `rawText`
 * snapshot of the model's raw output) that can echo back tenant document
 * content; `console.error`/`util.inspect` prints those extra fields for any
 * Error instance handed to it directly, so this call site must never log the
 * error object verbatim — only its name/message survive here. */
function sanitizeErrorForLog(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: "UnknownError", message: String(error) };
}

/** Shared shape for the three enrichment-layer degrade-path logs below
 * (enrichChunk/extractPropositions/extractEntities) — structured fields
 * only, never request/response body content, which could leak tenant
 * document content (same rationale each call site previously documented
 * individually). */
function logEnrichmentFailure(
  layer: "enrichChunk" | "extractPropositions" | "extractEntities",
  document: Document,
  chunkId: string,
  error: unknown,
): void {
  // eslint-disable-next-line no-console
  console.error(`indexing: ${layer} enrichment failed`, {
    tenantId: document.tenantId,
    documentId: document.sourceID,
    chunkId,
    layer,
    error: sanitizeErrorForLog(error),
  });
}

/**
 * Runs chunk -> (generate ids) -> enrich -> embed -> fact-context over an
 * already-mapped `Document`, and assembles the in-memory `DocumentWrite`
 * bundle ready for a single `DocumentStore.writeDocument` call.
 *
 * Ordering (plan-phase-2.md "Compute-then-persist ordering" step 1 vs 2):
 * the real `Chunker` runs and every chunk's `id` is generated app-side FIRST,
 * in full, before any per-chunk enrich/embed call begins — so
 * `embeddings.source_id`/`fact_context.subject_id` are unambiguous the moment
 * anything downstream references them.
 *
 * Never throws for an enrichment failure: a chunk whose `enrichChunk` call
 * throws is still written, with its raw content embedded (no prefix) and
 * empty prefix metadata (the degrade path, spec-indexing.md "Failure
 * handling" — "layers are additive, never blocking").
 */
export async function buildDocumentWrite(
  document: Document,
  contextDefaults: ContextDefaults,
  deps: IngestPipelineDeps,
  layerConfig: EnrichmentLayerDefaults,
): Promise<DocumentWrite> {
  const generateChunkId = deps.generateChunkId ?? defaultGenerateChunkId;

  const chunksWithIds = deps.chunker.chunk(document).map((chunk) => ({ ...chunk, id: generateChunkId() }));

  const chunks: ChunkWrite[] = [];
  for (const chunk of chunksWithIds) {
    chunks.push(await buildChunkWrite(chunk, document, contextDefaults, deps, layerConfig));
  }

  return {
    source: document.source,
    sourceID: document.sourceID,
    sourceUrl: document.sourceUrl,
    title: document.title,
    content: document.content,
    metadata: document.metadata,
    chunks,
  };
}

async function buildChunkWrite(
  chunk: Chunk & { id: string },
  document: Document,
  contextDefaults: ContextDefaults,
  deps: IngestPipelineDeps,
  layerConfig: EnrichmentLayerDefaults,
): Promise<ChunkWrite> {
  let embeddingInput = chunk.content;
  let prefixMetadata: Record<string, unknown> = {};

  try {
    // Outside any DB transaction (rule 9) — a cross-module call.
    const enrichment = await deps.enricher.enrichChunk(chunk.content, document.tenantId);
    embeddingInput = assembleEmbeddingPrefix(enrichment, chunk.content);
    prefixMetadata = { summary: enrichment.summary, intent: enrichment.intent, questions: enrichment.questions };
  } catch (error) {
    // Degrade path: embed raw content, leave prefix metadata empty, continue.
    // Never fails the whole IndexDocument/ReindexDocument call — but must be
    // observable, or a systemic enrichment-provider failure degrades every
    // document silently (same class of fix as connectors/runtime's
    // RunDueSyncs, commit cf514b4).
    logEnrichmentFailure("enrichChunk", document, chunk.id, error);
  }

  const embedding = await deps.embedder.embed(embeddingInput);
  const factContext = deriveFactContext(contextDefaults, document.assertedAt);
  // Layer 2 gate (docs/plans/plan-improve-code-indexing.md Phase 5): when
  // disabled, `buildPropositionWrites` — and therefore
  // `Enricher.extractPropositions` — is NEVER CALLED, not called-then-
  // discarded. The whole point of the gate is to avoid the LLM call itself.
  const propositions = layerConfig.layer2Enabled
    ? await buildPropositionWrites(chunk, document, factContext, deps)
    : [];

  return {
    id: chunk.id,
    content: chunk.content,
    chunkIndex: chunk.chunkIndex,
    tokenCount: chunk.tokenCount,
    metadata: prefixMetadata,
    embedding,
    embeddingModel: deps.embedder.model,
    factContext,
    propositions,
  };
}

/**
 * Layer 2 (spec-indexing.md "Layer 2 — Proposition extraction"): calls
 * `Enricher.extractPropositions`, embeds each returned proposition's content
 * (no Layer 1 prefix — propositions have none of their own), and derives
 * each proposition's own `FactContextWrite` from the chunk's row plus the
 * extraction's `ExtractedContext` overlay (`derivePropositionFactContext`).
 *
 * Degrades to `[]` on ANY failure — a failed/malformed extraction call, or
 * (defensively) a non-iterable/undefined result from a misbehaving fake —
 * exactly like Layer 1's `enrichChunk` degrade above: the chunk is still
 * indexed, it simply contributes no propositions this ingest
 * (spec-indexing.md "Failure handling": "layers are additive, never
 * blocking").
 */
async function buildPropositionWrites(
  chunk: Chunk & { id: string },
  document: Document,
  chunkFactContext: FactContextWrite,
  deps: IngestPipelineDeps,
): Promise<PropositionWrite[]> {
  const generateId = deps.generateChunkId ?? defaultGenerateChunkId;

  try {
    const extracted = await deps.enricher.extractPropositions(chunk.content, document.tenantId);

    const propositions: PropositionWrite[] = [];
    for (const proposition of extracted) {
      const embedding = await deps.embedder.embed(proposition.content);
      propositions.push({
        id: generateId(),
        content: proposition.content,
        embedding,
        embeddingModel: deps.embedder.model,
        factContext: derivePropositionFactContext(chunkFactContext, proposition.context),
        ...(proposition.context.supersedesRef !== undefined
          ? { supersedesRef: proposition.context.supersedesRef }
          : {}),
      });
    }
    return propositions;
  } catch (error) {
    // Degrade path: no propositions this ingest, chunk is still indexed —
    // but must be observable (see buildChunkWrite's identical rationale
    // above).
    logEnrichmentFailure("extractPropositions", document, chunk.id, error);
    return [];
  }
}

/**
 * Layer 4 (spec-indexing.md "Layer 4 — GraphRAG entity graph + community
 * detection"; this stage's task brief "indexing/'s WRITE PATH ONLY"): calls
 * `Enricher.extractEntities` for every already-built chunk of a document and
 * aggregates the results into ONE `GraphStore.upsertEntities`-shaped bundle
 * for the whole document (`GraphStore.upsertEntities` is a single
 * per-document call, not per-chunk — spec-indexing.md's frozen signature
 * takes `documentId`, not a chunk id).
 *
 * - Entities are deduped across chunks by `(type, name)` — the same
 *   resolution key `entities`' own `UNIQUE (tenant_id, type, name)`
 *   constraint (and AgeGraphStore's internal `entityKey`) uses — so a name
 *   mentioned in three chunks of the same document contributes one entry,
 *   not three (AgeGraphStore's own upsert is idempotent either way; this is
 *   purely an efficiency/clarity choice, documented as a judgment call).
 * - Every relationship's `fromEntity`/`toEntity` is ALSO registered into that
 *   same deduped entity set, even when the chunk's own `entities[]` array
 *   didn't separately list it. Root cause (found investigating
 *   `UnresolvableEntityReferenceError` recurring against live indexing
 *   traffic, 2026-08-31): the Layer 4 prompt never requires the model to
 *   echo a relationship endpoint into `entities[]` too, and this function's
 *   per-chunk degrade-on-failure (below) can independently drop the ONE
 *   chunk that would have listed an entity while a DIFFERENT chunk's
 *   relationship still references it by name — either way, the aggregate
 *   `entities[]` this function used to return could omit an entity a
 *   relationship in the SAME aggregate `relationships[]` still pointed at.
 *   `AgeGraphStore.upsertEntities` then had no row for that name (not in its
 *   own entities, not already stored) and threw `UnresolvableEntityReferenceError`,
 *   which — per `age-graph-store.ts`'s documented "propagate, don't degrade"
 *   contract for its own adapter/DB write — rolled back BOTH transactions'
 *   worth of work for the whole document, not just the one bad relationship.
 *   A relationship's endpoints are never invented here: `fromEntity`/
 *   `toEntity` already carry a fully-validated `{ type, name }` pair (the
 *   same `parseEntity` shape as `entities[]` itself — enrichment/'s
 *   `layer4-entity-extraction.ts`), so folding them into the entity set adds
 *   no data the model didn't already assert, it just makes the aggregate
 *   internally consistent before it ever reaches `GraphStore.upsertEntities`.
 * - Each relationship's `factContext` is derived from ITS OWN CHUNK's
 *   already-computed `factContext` (`chunk.factContext`, from `ChunkWrite`)
 *   via `derivePropositionFactContext` — REUSED verbatim from Layer 2 rather
 *   than reimplemented, since `ExtractedContext`
 *   (`enrichment/domain/dtos.ts`) and `PropositionContextOverlay`
 *   (`domain/proposition-context.ts`) are structurally identical: explicit
 *   scope replaces (never merges), sensitivity narrows only, same
 *   epistemic/temporal/env/region overlay rules (spec-indexing.md
 *   "Population at enrichment (Layers 2/4)": "each proposition/link context
 *   row is initialized from its chunk's row, then the `ExtractedContext`
 *   fields are overlaid" — the SAME sentence covers both layers).
 * - `supersedesRef` is carried through UNRESOLVED (raw text) — the actual
 *   lookup-and-write happens in `adapters/age/age-graph-store.ts`, which is
 *   the only place that has the relationship's own freshly-generated
 *   `fact_context` id in hand (`GraphStore.upsertEntities` returns `void`,
 *   so this compute-phase function has no id to resolve against yet).
 *
 * Degrades to contributing NO entities/relationships for a chunk whose
 * `extractEntities` call fails (or returns something non-iterable from a
 * misbehaving fake) — exactly like Layer 1/2's degrade paths above: the
 * chunk is still indexed, it simply contributes nothing to the graph this
 * ingest (spec-indexing.md "Failure handling": "layers are additive, never
 * blocking").
 */
export async function buildEntityExtractionWrite(
  chunks: ChunkWrite[],
  document: Document,
  deps: IngestPipelineDeps,
): Promise<EntityExtractionWrite> {
  const entities: EntityExtractionEntityWrite[] = [];
  const seenEntityKeys = new Set<string>();
  const relationships: EntityExtractionRelationshipWrite[] = [];

  const registerEntity = (entity: EntityExtractionEntityWrite): void => {
    const key = `${entity.type}::${entity.name}`;
    if (!seenEntityKeys.has(key)) {
      seenEntityKeys.add(key);
      entities.push({ type: entity.type, name: entity.name });
    }
  };

  for (const chunk of chunks) {
    try {
      const extraction = await deps.enricher.extractEntities(chunk.content, document.tenantId);

      for (const entity of extraction.entities ?? []) {
        registerEntity(entity);
      }

      for (const relationship of extraction.relationships ?? []) {
        // Guarantee the aggregate entity set always contains both endpoints
        // of every aggregate relationship — see this function's doc comment
        // "root cause" note above for why this can't be assumed from the
        // model's own `entities[]` array alone.
        registerEntity(relationship.fromEntity);
        registerEntity(relationship.toEntity);

        relationships.push({
          fromEntity: relationship.fromEntity,
          toEntity: relationship.toEntity,
          rel: relationship.rel,
          factContext: derivePropositionFactContext(chunk.factContext, relationship.context),
          ...(relationship.context.supersedesRef !== undefined
            ? { supersedesRef: relationship.context.supersedesRef }
            : {}),
        });
      }
    } catch (error) {
      // Degrade path: this chunk contributes no entities/relationships.
      // Never fails the whole IndexDocument/ReindexDocument call — but must
      // be observable (see buildChunkWrite's identical rationale above).
      logEnrichmentFailure("extractEntities", document, chunk.id, error);
    }
  }

  return { entities, relationships };
}
