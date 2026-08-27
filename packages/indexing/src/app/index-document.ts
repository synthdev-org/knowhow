// IndexDocument use case (plan-phase-2.md "Ingest use cases — IndexDocument";
// this stage's task brief steps a-f). Upsert, idempotent — see class doc.

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { parseAssertedAt } from "../domain/asserted-at.js";
import type { IndexDocumentInput, IndexDocumentResult } from "../domain/dtos.js";
import type { Chunker, DocumentStore, GraphStore } from "../domain/ports.js";
import { mapInputToDocument } from "./document-mapper.js";
import { buildDocumentWrite, buildEntityExtractionWrite } from "./ingest-pipeline.js";
import { assertTenantUsable } from "./tenant-usability.js";

export interface IndexDocumentDeps {
  chunker: Chunker;
  /** Ingest arm — `enrichChunk` (Layer 1), `extractPropositions` (Layer 2), and, additively, `extractEntities` (Layer 4) are called this phase. */
  enricher: Enricher;
  embedder: Embedder;
  tenantResolver: TenantResolver;
  documentStore: DocumentStore;
  /** Layer 4 (plan-phase-5.md "Layer 4 — GraphRAG"; this stage's task brief). Called AFTER `documentStore.writeDocument` resolves, since `GraphStore.upsertEntities`'s frozen signature takes the just-generated `documentId` (spec-indexing.md `GraphStore`) — never during the compute phase alongside `enricher`/`embedder` above. */
  graphStore: GraphStore;
  generateChunkId?: () => string;
}

/**
 * Upserts a document: maps the input, chunks it, enriches + embeds each
 * chunk (degrading to raw content on enrichment failure), derives one
 * `fact_context` row per chunk, then writes the whole bundle in a single
 * `DocumentStore.writeDocument` call. Redelivery of the same
 * `(tenantId, source, sourceID)` is harmless (architecture rule 12).
 *
 * Layer 4 (additive): once `writeDocument` returns a `documentId`, this
 * document's aggregated entity/relationship extraction
 * (`buildEntityExtractionWrite`, computed BEFORE the write like every other
 * cross-module Enricher call — architecture rule 9) is persisted via ONE
 * `graphStore.upsertEntities` call, skipped entirely when the aggregate is
 * empty (no entities AND no relationships extracted from any chunk — a
 * harmless no-op either way, but this avoids the round-trip). A
 * `graphStore.upsertEntities` failure PROPAGATES rather than degrading —
 * unlike an `Enricher` LLM-call failure (which degrades per chunk, see
 * `buildEntityExtractionWrite`'s own doc comment), this is indexing's own
 * adapter/DB write, the same failure-handling convention
 * `documentStore.writeDocument` already follows (see below) — and the whole
 * call is safe to retry (architecture rule 12): both `writeDocument` and
 * `graphStore.upsertEntities` are idempotent upserts, so a caller retrying
 * the entire `execute` call after a graph-write failure safely reconverges.
 *
 * Throws — before any write — on: an unparseable `assertedAt`; a
 * tenant-unusable `TenantResolver` result. Also throws (passthrough) on any
 * DB/infrastructure error from `documentStore.writeDocument` or
 * `graphStore.upsertEntities`. Never throws for an enrichment failure — that
 * chunk (and, for Layer 4, that chunk's entity/relationship contribution) is
 * still indexed, degraded.
 */
export class IndexDocument {
  constructor(private readonly deps: IndexDocumentDeps) {}

  async execute(input: IndexDocumentInput): Promise<IndexDocumentResult> {
    // (a) Validate assertedAt FIRST — before any other work, including the
    // tenant-usability check below (plan-phase-2.md step (a): "THROW
    // immediately if not, before any other work").
    const assertedAt = parseAssertedAt(input.assertedAt);

    await assertTenantUsable(this.deps.tenantResolver, input.tenantId, "index document");

    const document = mapInputToDocument(input, assertedAt);

    // (b)-(e): chunk -> generate ids -> enrich/embed (degrade-safe) ->
    // fact-context -> assemble DocumentWrite, all outside any DB transaction.
    const write = await buildDocumentWrite(document, input.contextDefaults, this.deps);

    // Layer 4, additive: same compute-phase, cross-module-call-outside-any-
    // transaction rule as (b)-(e) above — `extractEntities` is an Enricher
    // (cross-module) call, so it completes here, before any DB write begins.
    const entityExtraction = await buildEntityExtractionWrite(write.chunks, document, this.deps);

    // (f) One DocumentStore.writeDocument call — the only place the actual
    // persistence transaction happens.
    const result = await this.deps.documentStore.writeDocument(input.tenantId, write);

    // Layer 4: persist the graph AFTER the relational document/chunk write
    // succeeds — GraphStore.upsertEntities needs the just-generated
    // `documentId` (see this class's own doc comment above).
    if (entityExtraction.entities.length > 0 || entityExtraction.relationships.length > 0) {
      await this.deps.graphStore.upsertEntities(entityExtraction, result.documentId);
    }

    return result;
  }
}
