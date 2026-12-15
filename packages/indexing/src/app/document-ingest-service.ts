// DocumentIngestService — the single DocumentIngest implementation wiring the
// four use cases behind the one frozen connector-facing ingest port
// (docs/plans/plan-phase-2.md freeze #2; this stage's task brief item 5).
//
// COMPOSITION CHOICE (see final report): four separate use-case classes
// (IndexDocument/DeleteDocument/ListDocumentRefs/ReindexDocument), each
// independently constructible and unit-testable, composed here into one
// thin facade that implements `DocumentIngest` by delegating each method to
// its use case — rather than one class with all four methods' bodies
// inlined. Chosen so each use case keeps a single responsibility and its own
// focused test file (rule-testing rule 3 — "name tests after the behavior
// under test"), while the composition root still gets exactly one object
// satisfying the frozen port, per this stage's brief.

import type { CodeParser } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import type { DocumentRef, IndexDocumentInput, IndexDocumentResult } from "../domain/dtos.js";
import type { CodeAnalysisConfig, Chunker, ContainerIndexingPolicyResolver, DocumentIngest, DocumentStore, GraphStore } from "../domain/ports.js";
import { DeleteDocument } from "./delete-document.js";
import { IndexDocument, type IndexDocumentDeps } from "./index-document.js";
import { ListDocumentRefs } from "./list-document-refs.js";
import { ReindexDocument } from "./reindex-document.js";

export interface DocumentIngestServiceDeps {
  chunker: Chunker;
  /** Ingest arm — `enrichChunk` (Layer 1), `extractPropositions` (Layer 2), and, additively, `extractEntities` (Layer 4) are called this phase. */
  enricher: Enricher;
  embedder: Embedder;
  tenantResolver: TenantResolver;
  documentStore: DocumentStore;
  /** Layer 4 (plan-phase-5.md "Layer 4 — GraphRAG") — see IndexDocumentDeps's own doc comment (index-document.ts) for the full reasoning. */
  graphStore: GraphStore;
  /** docs/plans/plan-container-indexing-policy.md Phase 2 — threaded to IndexDocument/ReindexDocument below (replaces the fail-open EnrichmentLayerConfigResolver dep). */
  containerIndexingPolicyResolver: ContainerIndexingPolicyResolver;
  /** `indexing_llm_skipped_total` hook — threaded to both use cases. */
  onLlmSkipped?: IndexDocumentDeps["onLlmSkipped"];
  /** docs/plans/plan-code-ast-analysis.md Phase 3 — threaded to IndexDocument/ReindexDocument below exactly like every other cross-module dependency in this same three-file chain; see IndexDocumentDeps's own doc comment (index-document.ts) for the full reasoning. */
  codeParser?: CodeParser;
  /** docs/plans/plan-code-ast-analysis.md Phase 3 — required whenever `codeParser` is present. */
  codeAnalysisConfig?: CodeAnalysisConfig;
  /** Overridable for deterministic tests; defaults to `crypto.randomUUID`. */
  generateChunkId?: () => string;
  /** plan-workstream-7.md Phase 4 — threaded to IndexDocument only; see IndexDocumentDeps. */
  onDedupOutcome?: IndexDocumentDeps["onDedupOutcome"];
  dedup?: IndexDocumentDeps["dedup"];
}

export class DocumentIngestService implements DocumentIngest {
  private readonly indexDocumentUseCase: IndexDocument;
  private readonly deleteDocumentUseCase: DeleteDocument;
  private readonly listDocumentRefsUseCase: ListDocumentRefs;
  private readonly reindexDocumentUseCase: ReindexDocument;

  constructor(deps: DocumentIngestServiceDeps) {
    this.indexDocumentUseCase = new IndexDocument(deps);
    this.deleteDocumentUseCase = new DeleteDocument(deps);
    this.listDocumentRefsUseCase = new ListDocumentRefs(deps);
    this.reindexDocumentUseCase = new ReindexDocument(deps);
  }

  indexDocument(input: IndexDocumentInput): Promise<IndexDocumentResult> {
    return this.indexDocumentUseCase.execute(input);
  }

  deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void> {
    return this.deleteDocumentUseCase.execute(tenantID, source, sourceID);
  }

  listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]> {
    return this.listDocumentRefsUseCase.execute(tenantID, source);
  }

  reindexDocument(tenantID: string, source: string, sourceID: string): Promise<IndexDocumentResult> {
    return this.reindexDocumentUseCase.execute(tenantID, source, sourceID);
  }
}
