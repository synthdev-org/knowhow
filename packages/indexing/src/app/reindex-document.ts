// ReindexDocument use case (plan-phase-2.md "Ingest use cases —
// ReindexDocument"). Recomputes from already-stored content — no connector
// fetch; v1 caller is ops re-embed/reindex tooling, not connectors/runtime
// (plan-seams.md seam G, RESOLVED).

import type { CodeParser } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { DocumentNotFound } from "../domain/errors.js";
import type { IndexDocumentResult } from "../domain/dtos.js";
import { defaultEnrichmentLayerConfig, type EnrichmentLayerDefaults } from "../domain/enrichment-layer-defaults.js";
import type { CodeAnalysisConfig, Chunker, DocumentStore, EnrichmentLayerConfigResolver, GraphStore } from "../domain/ports.js";
import { mapStoredDocumentToDomain } from "./document-mapper.js";
import { buildDocumentWrite, buildEntityExtractionWrite, computeCodeAnalysis, logCodeAnalysisBranch } from "./ingest-pipeline.js";
import { assertTenantUsable } from "./tenant-usability.js";

export interface ReindexDocumentDeps {
  chunker: Chunker;
  enricher: Enricher;
  embedder: Embedder;
  tenantResolver: TenantResolver;
  documentStore: DocumentStore;
  /** Layer 4 (plan-phase-5.md "Layer 4 — GraphRAG") — see IndexDocumentDeps's own doc comment (index-document.ts) for the full reasoning; identical convention here. */
  graphStore: GraphStore;
  /** docs/plans/plan-improve-code-indexing.md Phase 5 — see IndexDocumentDeps's own doc comment (index-document.ts) for the full reasoning; identical convention here (the try/catch degrade logic is independently duplicated in each class, not shared). */
  enrichmentLayerConfigResolver: EnrichmentLayerConfigResolver;
  /** docs/plans/plan-code-ast-analysis.md Phase 3 — see IndexDocumentDeps's own doc comment (index-document.ts) for the full reasoning; identical convention here (the "same call site, real read tooling" reasoning given there is why this v1-ops-tooling caller needs it too — without it, ReindexDocument would silently never move an already-indexed document onto AST-derived chunking/entities). */
  codeParser?: CodeParser;
  /** docs/plans/plan-code-ast-analysis.md Phase 3 — required whenever `codeParser` is present; see IndexDocumentDeps's own doc comment. */
  codeAnalysisConfig?: CodeAnalysisConfig;
  generateChunkId?: () => string;
}

/**
 * Re-runs the same chunk -> enrich -> embed -> fact-context -> writeDocument
 * sequence as `IndexDocument`, but over the already-stored
 * `documents.content` for one `(tenantID, source, sourceID)` — no connector
 * fetch. Reselects the `Chunker` strategy from the stored `metadata.format`
 * (and recovers the original `ContextDefaults`/`assertedAt` the same way —
 * see `document-mapper.ts`'s judgment-call note). Layer 4, additive: also
 * re-runs `buildEntityExtractionWrite` + `graphStore.upsertEntities` over the
 * recomputed content, identical ordering/failure-handling to `IndexDocument`
 * (see that class's own doc comment).
 *
 * JUDGMENT CALL — entities/links are NOT cleaned up on re-ingestion (this
 * stage's task brief: "an entity may be referenced by MULTIPLE documents...
 * re-ingesting/deleting ONE document must not delete an entity still
 * referenced by another document's links"). `GraphStore`'s frozen signature
 * (spec-indexing.md) has no delete/remove method at all — only
 * `upsertEntities` (merge-only, idempotent), `detectCommunities`, and
 * `traverse` — so this use case has no port call available to remove a
 * no-longer-mentioned entity/relationship even if it wanted to, and adding
 * one would be a `GraphStore` port change this phase's "Contracts affected"
 * table explicitly rules out ("an adapter, not a port change"). Nor does the
 * schema track per-document link provenance (`links` has no `document_id`
 * column — `entities`/`links`' `UNIQUE` constraints are the ONLY
 * cross-document merge key, by design, so one entity/link row is never
 * "owned" by a single document to begin with). Given that, re-ingesting a
 * document with reduced/changed content simply UPSERTS whatever it extracts
 * this time; any entity/link this document no longer mentions is left as-is
 * (durable, possibly stale) rather than guessed-deleted — the safe default,
 * since a wrong guess would silently corrupt another document's still-valid
 * graph data, which is strictly worse than harmless staleness (Leiden
 * community detection re-runs from the CURRENT relational state each time,
 * so stale edges are naturally down-weighted there rather than actively
 * misleading a traversal). See this stage's final report for the full
 * reasoning and the test proving document A's re-ingestion never disturbs an
 * entity document B still references.
 *
 * Throws `DocumentNotFound` when no document is currently indexed for that
 * key — distinct from `DeleteDocument`'s no-op: reindex has no
 * already-satisfied goal state and no source content to act on. Also throws
 * on DB/infrastructure error, a `graphStore.upsertEntities` failure, or a
 * tenant-unusable `TenantResolver` result, checked before `documentStore` is
 * called.
 */
export class ReindexDocument {
  constructor(private readonly deps: ReindexDocumentDeps) {}

  async execute(tenantID: string, source: string, sourceID: string): Promise<IndexDocumentResult> {
    await assertTenantUsable(this.deps.tenantResolver, tenantID, "reindex document");

    const stored = await this.deps.documentStore.getStoredDocument(tenantID, source, sourceID);
    if (!stored) {
      throw new DocumentNotFound(tenantID, source, sourceID);
    }

    const { document, contextDefaults } = mapStoredDocumentToDomain(tenantID, source, sourceID, stored);

    // docs/plans/plan-code-ast-analysis.md Phase 3 — see IndexDocument's own
    // identical block (index-document.ts) for the full reasoning. Shared via
    // `computeCodeAnalysis`/`logCodeAnalysisBranch` (ingest-pipeline.ts) —
    // both call sites take identical inputs, so this is ordinary DRY reuse.
    const { codeMetadata, codeAnalysis, durationMs } = computeCodeAnalysis(document, this.deps.codeParser, this.deps.codeAnalysisConfig);
    logCodeAnalysisBranch(tenantID, document.sourceID, document.format, codeMetadata, this.deps.codeParser, codeAnalysis, durationMs);

    // docs/plans/plan-improve-code-indexing.md Phase 5 — see IndexDocument's
    // own identical block (index-document.ts) for the full reasoning; this
    // try/catch degrade logic is independently duplicated here, not shared.
    // docs/plans/plan-code-ast-analysis.md Phase 3: both calls gain
    // `document.metadata.language ?? null` as a real third argument.
    const language = codeMetadata.language ?? null;
    let layerConfig: EnrichmentLayerDefaults;
    try {
      layerConfig = await this.deps.enrichmentLayerConfigResolver.resolve(tenantID, document.source, language);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("indexing: resolveEnrichmentLayerConfig failed, falling back to source-type default", {
        tenantId: tenantID,
        documentId: document.sourceID,
        source: document.source,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: "UnknownError", message: String(error) },
      });
      layerConfig = defaultEnrichmentLayerConfig(document.source, language);
    }
    // eslint-disable-next-line no-console
    console.log("indexing: resolved enrichment layer config", {
      tenantId: tenantID,
      source: document.source,
      layer2Enabled: layerConfig.layer2Enabled,
      layer4Enabled: layerConfig.layer4Enabled,
    });

    const write = await buildDocumentWrite(document, contextDefaults, this.deps, layerConfig, codeAnalysis);
    const entityExtraction = layerConfig.layer4Enabled
      ? await buildEntityExtractionWrite(write.chunks, document, this.deps, codeAnalysis)
      : { entities: [], relationships: [] };

    const result = await this.deps.documentStore.writeDocument(tenantID, write);

    if (entityExtraction.entities.length > 0 || entityExtraction.relationships.length > 0) {
      await this.deps.graphStore.upsertEntities(entityExtraction, result.documentId);
    }

    return result;
  }
}
