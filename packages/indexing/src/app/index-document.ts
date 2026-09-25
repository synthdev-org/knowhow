// IndexDocument use case (plan-phase-2.md "Ingest use cases — IndexDocument";
// this stage's task brief steps a-f). Upsert, idempotent — see class doc.

import type { CodeParser } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { parseAssertedAt } from "../domain/asserted-at.js";
import type { IndexDocumentInput, IndexDocumentResult } from "../domain/dtos.js";
import { defaultEnrichmentLayerConfig, type EnrichmentLayerDefaults } from "../domain/enrichment-layer-defaults.js";
import type { CodeAnalysisConfig, Chunker, DocumentStore, EnrichmentLayerConfigResolver, GraphStore } from "../domain/ports.js";
import { mapInputToDocument } from "./document-mapper.js";
import { buildDocumentWrite, buildEntityExtractionWrite, computeCodeAnalysis, logCodeAnalysisBranch } from "./ingest-pipeline.js";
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
  /** docs/plans/plan-improve-code-indexing.md Phase 5 — resolved ONCE per `execute()` call, right after `mapInputToDocument`, and used to gate both Layer 2 and Layer 4. A resolver failure degrades to `defaultEnrichmentLayerConfig(document.source)` rather than propagating (see `execute`'s own try/catch). */
  enrichmentLayerConfigResolver: EnrichmentLayerConfigResolver;
  /** docs/plans/plan-code-ast-analysis.md Phase 3 — OPTIONAL: no kill switch
   * exists (this system has never been deployed), but the dep itself stays
   * optional so every existing/test construction of `IndexDocumentDeps`
   * that predates this phase keeps compiling. When present AND the document
   * is `format === "code"` AND its metadata names a language `codeParser`
   * `supports()`, `execute()` runs `codeParser.parseFile` ONCE, right after
   * `mapInputToDocument`, and reuses the result for both AST chunking
   * (`buildDocumentWrite`) and static entity/relationship extraction
   * (`buildEntityExtractionWrite`) — "one parse, two consumers" (this
   * plan's Assumptions). Runs synchronously, on the main thread, inline in
   * `execute()` — a deliberate, bounded tradeoff for this single-file-per-
   * call path (see this plan's Phase 3 "Ingest-time parse stays on the main
   * thread"), unlike Phase 4's worker-thread-dispatched batch job. */
  codeParser?: CodeParser;
  /** docs/plans/plan-code-ast-analysis.md Phase 3 — required whenever `codeParser` is present; carries the ingest-time parse timeout budget (own config namespace, architecture rule 13). */
  codeAnalysisConfig?: CodeAnalysisConfig;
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

    // docs/plans/plan-code-ast-analysis.md Phase 3 — "one parse, two
    // consumers": a Tier-1/2-language `code` document gets ONE
    // `codeParser.parseFile` call here, right after `mapInputToDocument`,
    // reused by BOTH AST chunking (`buildDocumentWrite` below) and static
    // entity/relationship extraction (`buildEntityExtractionWrite` below) —
    // never two separate parses. Runs synchronously, inline, on the main
    // thread — a deliberate, bounded tradeoff for this single-file-per-call
    // path (see this plan's Phase 3 "Ingest-time parse stays on the main
    // thread"), unlike Phase 4's worker-thread-dispatched batch job.
    // Shared with ReindexDocument via `computeCodeAnalysis` (ingest-pipeline.ts)
    // — both call sites take identical inputs, so this is ordinary DRY reuse.
    const { codeMetadata, codeAnalysis, durationMs } = computeCodeAnalysis(document, this.deps.codeParser, this.deps.codeAnalysisConfig);
    logCodeAnalysisBranch(input.tenantId, document.sourceID, document.format, codeMetadata, this.deps.codeParser, codeAnalysis, durationMs);

    // docs/plans/plan-improve-code-indexing.md Phase 5 — resolved exactly
    // once, right after mapInputToDocument (document.source is now known),
    // before buildDocumentWrite/buildEntityExtractionWrite. A resolver
    // failure degrades to the pure defaultEnrichmentLayerConfig rather than
    // failing the whole ingest (spec-indexing.md "Failure handling": "layers
    // are additive, never blocking" — a config-resolution hiccup shouldn't be
    // a harder failure than an enrichment-provider hiccup already degrades
    // from today). docs/plans/plan-code-ast-analysis.md Phase 3: both calls
    // gain `document.metadata.language ?? null` as a real third argument —
    // this is what lets `resolve`'s language-tiered default (`AST_COVERED_
    // LANGUAGES`) actually take effect for a `code` document.
    const language = codeMetadata.language ?? null;
    let layerConfig: EnrichmentLayerDefaults;
    try {
      layerConfig = await this.deps.enrichmentLayerConfigResolver.resolve(input.tenantId, document.source, language);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("indexing: resolveEnrichmentLayerConfig failed, falling back to source-type default", {
        tenantId: input.tenantId,
        documentId: document.sourceID,
        source: document.source,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: "UnknownError", message: String(error) },
      });
      layerConfig = defaultEnrichmentLayerConfig(document.source, language);
    }
    // Always logged, success or fallback — a skipped call writes zero
    // llm_usage_log rows either way, so this is the only signal
    // distinguishing "correctly disabled" from "resolver bug".
    // eslint-disable-next-line no-console
    console.log("indexing: resolved enrichment layer config", {
      tenantId: input.tenantId,
      source: document.source,
      layer2Enabled: layerConfig.layer2Enabled,
      layer4Enabled: layerConfig.layer4Enabled,
    });

    // (b)-(e): chunk -> generate ids -> enrich/embed (degrade-safe) ->
    // fact-context -> assemble DocumentWrite, all outside any DB transaction.
    const write = await buildDocumentWrite(document, input.contextDefaults, this.deps, layerConfig, codeAnalysis);

    // Layer 4, additive: same compute-phase, cross-module-call-outside-any-
    // transaction rule as (b)-(e) above — `extractEntities` is an Enricher
    // (cross-module) call, so it completes here, before any DB write begins.
    // Skipped entirely (not called-then-discarded) when layer4 is disabled —
    // same gating rule as Layer 2's buildPropositionWrites skip above. When
    // `codeAnalysis` is non-null, `buildEntityExtractionWrite` takes the
    // static AST-derived path and never calls `this.deps.enricher` at all
    // (docs/plans/plan-code-ast-analysis.md Phase 3, "zero LLM calls").
    const entityExtraction = layerConfig.layer4Enabled
      ? await buildEntityExtractionWrite(write.chunks, document, this.deps, codeAnalysis)
      : { entities: [], relationships: [] };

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
