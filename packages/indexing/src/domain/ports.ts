// Port interfaces owned by indexing/domain (architecture rule 3: "ports are
// interfaces owned by the domain, not the adapter"). Quoted from
// docs/plans/plan-phase-2.md's "Ingest use cases", "DocumentStore", and
// "Chunker" sections, adjusted only for TypeScript idiom (module imports,
// doc-comments). No adapters are built this phase — only VectorStore,
// DocumentStore, and Tokenizer get a real adapter, in a later stage.

import type { CodeFileAnalysis, CodeUnit } from "@knowhow/code-analysis";
import type { MemoryCostingLastRun, MemoryCostingPatch, MemoryCostingSettings } from "./memory-costing.js";

import type {
  CandidateHit,
  Chunk,
  ChunkDetail,
  CodeContainerContentBatch,
  ContainerProfileLookupRequest,
  ContainerProfilePointer,
  CodeContainerFile,
  CodeContainerMetadata,
  CodeContainerRef,
  CodeContainerScope,
  CodeLanguageDistributionEntry,
  CommunityAssignment,
  CommunitySummary,
  ConflictDisposition,
  ConflictStatus,
  ConflictSummary,
  DedupIncoming,
  DedupState,
  Document,
  DocumentDetail,
  DocumentRef,
  DocumentSourceSummary,
  DocumentSummary,
  DocumentWrite,
  EntitySummary,
  FactWithContent,
  GetAggregateDetailRequest,
  GetDetailRequest,
  GraphNode,
  IndexDocumentInput,
  IndexDocumentResult,
  LinkSummary,
  ListReq,
  NeighborsRequest,
  OffLoopParseResult,
  Page,
  PropositionDetail,
  RaptorMember,
  RelatedEdge,
  RelatedEntitiesForRequest,
  RelatedEntitiesForResult,
  ResolveEntityRequest,
  ResolvedEntity,
  SearchCandidatesRequest,
  Sensitivity,
  StoredDocument,
  SummaryArtifactSummary,
  SummaryDetail,
  SummaryWrite,
} from "./dtos.js";
import type { EnrichmentLayerDefaults } from "./enrichment-layer-defaults.js";
import type { EffectiveIndexingPolicy, PolicyLayer } from "./container-indexing-policy.js";

// -----------------------------------------------------------------------
// Connector-facing ingest port (freeze #2). One narrow door
// connectors/runtime uses to write/inspect indexing data (architecture rule
// 14) - distinct from the future IndexQuery read port (Phase 4).
// `reindexDocument`'s v1 consumer is ops re-embed/reindex tooling, not the
// runtime (plan-seams.md seam G, RESOLVED).
// -----------------------------------------------------------------------
export interface DocumentIngest {
  indexDocument(input: IndexDocumentInput): Promise<IndexDocumentResult>;
  deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void>;
  listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]>;
  reindexDocument(tenantID: string, source: string, sourceID: string): Promise<IndexDocumentResult>;
}

// -----------------------------------------------------------------------
// DocumentSummaryReader - a new, separate, exported cross-module read port
// (docs/specs/spec-manage-confluence-index.md Decision 3; docs/plans/
// plan-manage-confluence-index.md WP3, Assumption A4) - NOT a widening of
// DocumentIngest above (architecture rule 14: a distinct consumer
// relationship - report-facing, not connector-facing). Its one real
// consumer is accounts/app's GetConfluencePageReport, which needs only
// `sourceUrl` per `sourceId`, bounded to one report page's worth of ids
// (<=50, enforced by the caller, not this port). Implemented by
// GetDocumentSummaries (app/get-document-summaries.ts), which delegates
// internally to DocumentStore.getSummariesByIds below (indexing-internal
// plumbing, never itself exported outside indexing/) - accounts/app only
// ever imports this port / GetDocumentSummaries, never DocumentStore
// directly.
// -----------------------------------------------------------------------
export interface DocumentSummaryReader {
  getSummariesByIds(tenantId: string, source: string, sourceIds: readonly string[]): Promise<DocumentSourceSummary[]>;
}

// -----------------------------------------------------------------------
// CodeContainerReader - a public cross-module read port (docs/plans/plan-
// codebase-conventions.md Phase 1; consumed by conventions/app). It exists so
// no other module reads `DocumentStore.listCodeContainerFiles`, which loads a
// whole container's content and is "not a cross-module contract". Metadata
// first, content in bounded batches; every cap and the container's path
// exclusions are enforced inside the SQL, never after materialising content.
// Plain DTOs only (rule 10). Exclusion patterns arrive in the request (the
// composition root builds them from connector config).
// -----------------------------------------------------------------------
export interface CodeContainerReader {
  /** Every `(repo, branch)` container the tenant has code documents in; `[]` for none. */
  listContainers(tenantId: string): Promise<CodeContainerRef[]>;
  /** Per-file path/size/language/hash (at most `maxFiles`) plus the container's context defaults.
   * Throws `ContainerSensitivityUnavailableError` when sensitivity is missing or unknown. */
  readMetadata(scope: CodeContainerScope, maxFiles: number): Promise<CodeContainerMetadata>;
  /** Content of the given files, capped at `maxBytes` total (UTF-8) inside the query; at most 500 ids. */
  readContentBatch(scope: CodeContainerScope, sourceIDs: readonly string[], maxBytes: number): Promise<CodeContainerContentBatch>;
}

// -----------------------------------------------------------------------
// ContainerProfileLookup - public read port (docs/plans/plan-codebase-conventions.md
// Phase 5; consumed by search/app through its own thin port). Maps a page of
// search-hit refs (chunk or proposition; summaries and communities span
// documents and get none) to the stable document id of the profile of the
// hit's code container, ONLY when the caller may retrieve that profile. Returns
// nothing when profiles are switched off or the tenant is not allowlisted.
// Plain DTOs only (rule 10); a failure is the caller's to degrade (rule 12).
// -----------------------------------------------------------------------
export interface ContainerProfileLookup {
  lookup(request: ContainerProfileLookupRequest): Promise<ContainerProfilePointer[]>;
}

// -----------------------------------------------------------------------
// OffLoopCodeParser - public port: parses files on the worker thread
// (never the event loop that serves live MCP) and reports crashed or
// unparsed files as data, with no callback. Wraps CodeAnalysisWorkerRunner.
// -----------------------------------------------------------------------
export interface OffLoopCodeParser {
  parseFiles(files: readonly CodeAnalysisWorkerParseInput[], timeoutMicros: number): Promise<OffLoopParseResult>;
}

// -----------------------------------------------------------------------
// DocumentStore - indexing-internal relational-persistence port (not a
// cross-module contract; other modules read code containers through the public
// CodeContainerReader above, ADR 0011; spec-indexing.md names it an unnamed "relational
// persistence" adapter capability, plan-phase-2.md names it so the ingest use
// cases depend on a port, not the adapter directly - rules 2/3/5). Distinct
// from VectorStore: DocumentStore owns the documents/chunks/fact_context
// relational rows and the single write transaction; VectorStore.upsert runs
// inside that same adapter's transaction to land the embedding rows (rule 9 -
// no cross-module DB transaction; both are indexing's own SQL).
// -----------------------------------------------------------------------
export interface DocumentStore {
  // Single write txn: upsert the documents row on (tenant_id, source,
  // source_id) -> run the ordered re-ingestion cleanup -> insert the
  // freshly-computed chunks, their embeddings (source_type='chunk',
  // source_id=chunk.id), and one fact_context row per chunk
  // (subject_type='chunk', subject_id=chunk.id). Idempotent: redelivery is
  // harmless.
  // `rowVersion` is an opaque token for the row as written (`IngestDedupStore.confirmIngest`).
  writeDocument(tenantID: string, doc: DocumentWrite): Promise<IndexDocumentResult & { rowVersion: string }>;

  // Real DELETE on the documents row (chunks ON DELETE CASCADE fires); the
  // polymorphic embeddings + fact_context rows are deleted explicitly in the
  // same txn first. No-op on absent.
  deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void>;

  // Narrow read for the sweep-diff backstop; reads documents only (no join,
  // no context fields).
  listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]>;

  // Fetch the already-stored content for ReindexDocument; null when absent
  // (-> DocumentNotFound).
  getStoredDocument(tenantID: string, source: string, sourceID: string): Promise<StoredDocument | null>;

  // Batch read backing DocumentSummaryReader/GetDocumentSummaries above
  // (docs/plans/plan-manage-confluence-index.md WP3, Assumption A4) - no
  // join, no context fields, same "narrow read" discipline as
  // listDocumentRefs above. Returns a row only for a sourceID that
  // currently exists; a sourceID with no matching document is simply
  // absent from the result (never an error) - GetConfluencePageReport
  // relies on exactly this to omit a status row whose document was
  // deleted from indexing/ between its two reads.
  getSummariesByIds(tenantID: string, source: string, sourceIDs: readonly string[]): Promise<DocumentSourceSummary[]>;

  // Backs `resolve-cross-file-edges.ts` (docs/plans/plan-code-ast-analysis.md
  // Phase 4) — a new, genuinely REQUIRED (not optional) method, so every
  // implementer of this interface must gain it in the same change (this
  // phase updates all three: the real PgDocumentStore below, and both
  // `satisfies DocumentStore` test doubles in index-document.test.ts/
  // reindex-document.test.ts, which may legitimately stub it to return `[]`
  // since neither of those tests exercises it). Every current file in ONE
  // container (`source = 'code'`, `metadata->>'repo' = repo`,
  // `metadata->>'branch' = branch`), tenant-scoped — never reaches across
  // containers or tenants.
  listCodeContainerFiles(tenantID: string, repo: string, branch: string): Promise<CodeContainerFile[]>;

  // Backs `resolve-cross-file-edges.ts`'s OWN composition-root scheduling loop
  // (docs/plans/plan-code-ast-analysis.md Phase 4, "Own scheduling loop at the
  // composition root") — container DISCOVERY, distinct from
  // `listCodeContainerFiles` above (which reads one ALREADY-KNOWN container's
  // files). Every distinct `(repo, branch)` pair currently present among this
  // tenant's `source = 'code'` documents, tenant-scoped (the same
  // tenant_id-parameterized + RLS double-scoping convention as every other
  // tenant-scoped method in this file). A tenant with no code documents at all
  // returns `[]`, never an error — the resolution scheduler's own per-tenant
  // tick simply has nothing to iterate that tick. Required, not optional, so
  // every implementer of this interface gains it in the same change (this
  // phase updates all three: the real `PgDocumentStore` below, and both
  // `satisfies DocumentStore` test doubles in index-document.test.ts/
  // reindex-document.test.ts, which may legitimately stub it to return `[]`
  // since neither of those tests exercises it — same convention already
  // established for `listCodeContainerFiles` above).
  listCodeContainers(tenantID: string): Promise<CodeContainerRef[]>;

  // Backs `tools/get-code-language-telemetry.ts` (docs/plans/plan-extend-
  // graph.md Phase 6, "Build minimal queryable per-tenant, per-language
  // code-corpus telemetry" — Workstream B's language-admission evidence and
  // Workstream C's usage-ranking read share this one capability). A
  // `GROUP BY metadata->>'language'` aggregate over `source='code'`
  // documents, tenant-scoped — same narrow-read discipline as
  // `listDocumentRefs`/`getSummariesByIds`/`listCodeContainerFiles` above.
  // Required, not optional, so every implementer of this interface gains it
  // in the same change (this phase updates all three: the real
  // `PgDocumentStore` below, and both `satisfies DocumentStore` test doubles
  // in index-document.test.ts/reindex-document.test.ts, which may
  // legitimately stub it to return `[]` since neither of those tests
  // exercises it — same convention already established for
  // `listCodeContainerFiles`/`listCodeContainers` above). A tenant with no
  // code documents at all returns `[]`, never an error.
  getCodeLanguageDistribution(tenantID: string): Promise<CodeLanguageDistributionEntry[]>;

  // AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1/2, 2026-09-26). Backs the
  // tenant-wide cross-container candidate-index build step (spec-code-ast-analysis.md "Scale" —
  // "Port-shape decision for the tenant-wide read"). A sibling of `listCodeContainerFiles` above,
  // NOT a replacement: `listCodeContainerFiles` keeps its existing unfiltered contract for
  // `resolve-cross-file-edges.ts`'s own per-container `repoFiles` read. This method exists
  // because reusing `listCodeContainerFiles` once per container across a whole tenant was
  // evaluated and rejected — it returns every file's FULL content
  // (`CodeContainerFile[]`/`content` included), and calling it tenant-wide would materialize
  // every file's content across every container in memory at once, exactly the
  // `repoFiles`-shaped memory-footprint risk the tenant-wide candidate index (`
  // CrossContainerCandidate`, @knowhow/code-analysis) is designed to avoid (it is deliberately
  // never `repoFiles`-shaped — no `content` field survives past this read).
  //
  // `basenames` filters at the SQL layer (`WHERE` path-basename IN (...)) so only the
  // (typically 0-1) manifest file(s) per container — `package.json`/`composer.json`/`go.mod`/
  // `pyproject.toml`/`setup.py` — ever leave Postgres, never every file in the container. One
  // container in ONE tenant per call (repo, branch, tenantID), tenant-scoped exactly like
  // `listCodeContainerFiles` (never reaches across containers or tenants on its own — the
  // tenant-wide index builder is the caller that loops this once per container returned by
  // `listCodeContainers(tenantID)`). Returns `[]`, never an error, when the container has no file
  // whose basename matches any entry in `basenames` (e.g. a container with no manifest at all).
  listCodeContainerManifestFiles(
    tenantID: string,
    repo: string,
    branch: string,
    basenames: string[],
  ): Promise<CodeContainerFile[]>;
}

// -----------------------------------------------------------------------
// CodeResolutionCursorStore - indexing-internal port (not a cross-module
// contract; `resolve-cross-file-edges.ts`'s only consumer), owning
// `code_resolution_cursor` (migrations/0017_create_code_resolution_cursor.sql
// — docs/plans/plan-code-ast-analysis.md Phase 4). Deliberately a SEPARATE
// port from `DocumentStore` even though both are indexing-internal
// relational-persistence concerns: `DocumentStore` owns
// `documents`/`chunks`/`fact_context` (its own header comment); this table is
// a distinct concept (a per-container incremental-resolution watermark, not a
// document), so it gets its own narrow port — same "one port per real,
// distinct data concept" convention `RaptorStore`/`CommunityStore` already
// established for `summaries`/`communities` in this same file.
// -----------------------------------------------------------------------
export interface CodeResolutionCursorStore {
  /** `null` means "never run for this container" — a full pass (Phase 4's
   * "Incremental resolution cursor" design). */
  getResolvedAsOf(tenantID: string, repo: string, branch: string): Promise<string | null>;
  /** Upserts on `(tenant_id, repo, branch)` — the table's own primary key
   * (migrations/0017). Idempotent; safe to call every run. */
  upsertResolvedAsOf(tenantID: string, repo: string, branch: string, resolvedAsOf: string): Promise<void>;
}

// -----------------------------------------------------------------------
// CodeAnalysisWorkerRunner - indexing-internal port (not a cross-module
// contract; `resolve-cross-file-edges.ts`'s only consumer). Wraps
// `@knowhow/code-analysis`'s synchronous, CPU-bound `CodeParser.parseFile`
// behind a single, long-lived Node `worker_threads` worker (Phase 4, step 3
// — "dispatched, one file at a time, to a single long-lived Node
// worker_threads worker ... spawned once per resolution run and reused
// across every file in that run"), so that work never blocks
// `apps/server`'s single event loop (the same process serving live
// MCP/search requests). Owned by domain (rule 3) so `resolve-cross-file-
// edges.ts` (app) never imports `node:worker_threads` directly (rule 2 —
// app orchestrates domain + ports, never infrastructure) and so its own
// orchestration unit tests can fake this entirely (no real worker spawned),
// while the worker mechanism itself gets its own dedicated test against a
// real `worker_threads.Worker` (this phase's own testing brief).
// -----------------------------------------------------------------------
export interface CodeAnalysisWorkerParseInput {
  /** Matches `documents.source_id` — carried through so a crash/result can be
   * attributed back to the originating `CodeContainerFile`. */
  sourceID: string;
  content: string;
  language: string;
  path: string;
  repo: string;
  branch: string;
}

export interface CodeAnalysisWorkerRunner {
  /**
   * Parses every file in `files`, one at a time, on a single worker thread
   * spawned for (and reused across) this whole call — never one worker per
   * file. Returns a map keyed by `sourceID`; a file that crashed the worker
   * (see `onWorkerCrash` below) or otherwise produced no result is simply
   * ABSENT from the map, never a thrown error or a `null` entry (`null` is
   * reserved for `CodeParser.parseFile`'s own "parse failure, not a crash"
   * contract — a genuinely different case the worker forwards verbatim).
   *
   * A worker crash (`error` event, or a non-zero `exit`) is reported via
   * `onWorkerCrash` — carrying the in-flight file's path/sourceID — and a
   * FRESH worker is spawned to continue the remaining files in `files`; this
   * method itself NEVER rejects because of a worker crash (Phase 4's own
   * "one crashed file doesn't silently truncate the rest of the container's
   * run"). It rejects only for a genuine caller-error case (e.g. `files`
   * containing an unsupported/empty `content` the worker script itself
   * cannot even attempt) — the exact boundary is an adapter concern; callers
   * should treat any rejection as "outside the isolated crash-handling path"
   * per `resolve-cross-file-edges.ts`'s own cursor-advancement rule.
   */
  parseFiles(
    files: readonly CodeAnalysisWorkerParseInput[],
    timeoutMicros: number,
    onWorkerCrash: (context: { sourceID: string; path: string }, error: unknown) => void,
  ): Promise<Map<string, CodeFileAnalysis | null>>;

  /**
   * AMENDED (docs/plans/plan-workstream-d.md Phase 3, "setup.py RCE surface"): a SECOND
   * operation on this same port — extracting a manifest-declared package name off the main
   * thread, guarded by the SAME main-thread wall-clock watchdog mechanism `parseOneFile`'s own
   * private implementation already uses to bound `CodeParser.parseFile` (mirrored, not
   * reinvented, by the concrete adapter — see its own doc comment). Structurally implements
   * `@knowhow/code-analysis`'s own `ManifestExtractionRunner` port (code-analysis/domain/
   * ports.ts) — that package owns the PORT (its adapter, `PythonCrossFileResolver`, is the
   * consumer, per architecture rule 3), this package owns the one real, worker-thread-backed
   * IMPLEMENTATION, wired together only at `apps/server`'s composition root (rule 5/13), exactly
   * like `PgDocumentStore` satisfying indexing/domain's own `DocumentStore` port.
   *
   * `manifestKind` is a literal union (currently just `"setup.py"` — Python's only manifest
   * format with a genuine code-execution surface; every other Tier-1 manifest format is
   * declarative and parsed in-process, no worker dispatch needed) so a FUTURE manifest format
   * needing this identical defense-in-depth (size cap + non-backtracking-safe bounded extraction
   * + worker-thread watchdog) widens this union and reuses this one mechanism, rather than a
   * second, format-specific protocol.
   *
   * NEVER THROWS for a manifest-content-driven outcome — a worker crash (`error` event, or a
   * non-zero `exit`) OR this operation's own watchdog firing both resolve to `null` (after
   * invoking this adapter's own constructor-supplied logging callback,
   * `onManifestExtractionWorkerCrash`/`onManifestExtractionWatchdogTimeout` respectively), mirroring
   * `extractCandidateName?()`'s own "never throws" port contract. DOES still throw
   * `CodeAnalysisWorkerScriptNotFoundError`/`CodeAnalysisWorkerTsxUnavailableError` up front — a
   * deployment misconfiguration, not a manifest-content risk, the same split `parseFiles` already
   * draws for those two error classes.
   *
   * Unlike `parseFiles` (one worker reused across an entire batch), this spawns and terminates
   * its OWN worker for this one call — there is no batch to amortize a long-lived worker across
   * here, and a fresh worker per call keeps one hung/crashed extraction from ever affecting a
   * later, unrelated one.
   */
  extractManifestName(manifestKind: "setup.py", content: string, timeoutMicros: number): Promise<string | null>;
}

// -----------------------------------------------------------------------
// VectorStore - owned by indexing/domain. `upsert` is the only method Phase 2
// exercises (one row per chunk embedding, written inside DocumentStore's
// adapter transaction - see note above). `search` is a Phase-4 read-path
// concern; JUDGMENT CALL: declared now with a minimal placeholder signature
// (rather than omitted) so the port doesn't need a later signature-widening
// change, mirroring the "declare-at-freeze, implement later" pattern already
// used for Enricher's four not-yet-implemented methods (plan-seams.md seam
// C) and GraphStore below. Its exact return shape is genuinely Phase 4's to
// fix against spec-search.md's ScoredRef.
// -----------------------------------------------------------------------
export interface VectorStore {
  upsert(
    tenantID: string,
    sourceType: "chunk" | "proposition" | "summary" | "community",
    sourceId: string,
    embedding: number[],
    model: string,
  ): Promise<void>;

  // Placeholder shape only - not implemented, not called this phase.
  search(
    tenantID: string,
    embedding: number[],
    opts: { sourceTypes: Array<"chunk" | "proposition" | "summary" | "community">; limit: number },
  ): Promise<unknown>;
}

// -----------------------------------------------------------------------
// GraphStore - owned by indexing/domain. Declared, unimplemented, and
// unreferenced by any Phase-2 use case (deferred to Phase 5's AGE adapter).
// Declared with spec-indexing.md's full normative shape rather than an empty
// stub - see the JUDGMENT CALL note on CommunityAssignment/GraphNode in
// dtos.ts.
// -----------------------------------------------------------------------
export interface GraphStore {
  upsertEntities(
    entities: { entities: Array<{ type: string; name: string }>; relationships: unknown[] },
    documentId: string,
  ): Promise<void>;
  detectCommunities(): Promise<CommunityAssignment[]>;
  // `accessLevel` — added 2026-09-05 (fixed a real, unflagged authz gap: the
  // depth>1 arm previously returned every reachable node with NO sensitivity
  // check at all, unlike depth-1's `passesHardFilters`
  // — see age-graph-store.ts's `traverse` "SENSITIVITY HARD FILTER" note for
  // the full writeup). Required, not optional, so no caller can silently
  // fall back to "unfiltered".
  //
  // `asOf`/`includeExpired`/`recurringWindowsEnabled` — added (closes the
  // "Temporal/supersession hard-filtering at depth > 1" gap this port's
  // comment used to document as known-and-open): depth>1 previously ignored
  // a relationship's `effectiveFrom`/`effectiveUntil` window entirely, so an
  // expired relationship fact (e.g. a time-boxed access grant or
  // partnership) kept being traversed and returned as current forever, no
  // matter what `asOf`/`includeExpired` the caller passed — unlike depth-1's
  // `passesHardFilters`, which already enforces this via
  // `isWithinTemporalWindow`. (Supersession is NOT part of this fix: a
  // `links` row's `fact_context` can never actually become a
  // `fact_supersessions` target — the in-text resolver's candidate pool is
  // `subject_type = 'proposition'` only, and `PgReconciliationSource` only
  // ever enumerates chunk/proposition facts — so depth-1's own
  // `passesHardFilters` call for `links` already always passes a hard-coded
  // `isSuperseded = false`; there is no real supersession state to mirror at
  // depth>1 either.) All three are optional, defaulting to "no temporal
  // filtering" (the exact pre-fix behavior) when `asOf` is omitted — the
  // one real caller (`pg-index-query.ts`'s `neighbors`) always supplies all
  // three from its own `NeighborsRequest`/`recurringWindowsEnabled`.
  traverse(
    entityID: string,
    depth: number,
    relFilter: string[] | undefined,
    accessLevel: Sensitivity,
    asOf?: string,
    includeExpired?: boolean,
    recurringWindowsEnabled?: boolean,
  ): Promise<GraphNode[]>;
}

// -----------------------------------------------------------------------
// Chunker - owned by indexing/domain. Pure, deterministic, no I/O; its only
// dependency is the injected Tokenizer (itself pure). Per rule-testing rule
// 4, Chunker is a type indexing owns outright - it is exercised directly (not
// faked) in its own tests; other stages fake Tokenizer only.
//
// `precomputed?.codeUnits` - added (docs/plans/plan-code-ast-analysis.md
// Phase 3; strictly additive optional second parameter, verified against
// this port's one real call site so every existing caller stays valid
// as-is). When supplied (a Tier-1-language `code` document that parsed
// successfully - app/index-document.ts's/reindex-document.ts's own guard),
// `DefaultChunker.chunk` uses these AST-derived units directly instead of
// running `splitIntoUnits`'s regex heuristic - see default-chunker.ts.
// -----------------------------------------------------------------------
/**
 * Ingest-dedup lookup (docs/plans/plan-workstream-7.md A4, D11, D14). One narrow port, plain DTOs
 * (rules 10, 14). `PgDocumentStore` implements it in addition to `DocumentStore`. Returns `null`
 * when no row exists for the key. Throws on timeout/infrastructure failure: callers fail open (D3).
 */
export interface IngestDedupStore {
  getDedupState(
    tenantID: string,
    source: string,
    sourceID: string,
    incoming: DedupIncoming,
    timeoutMs: number,
  ): Promise<DedupState | null>;

  /**
   * Stamps a document written unstamped, after its graph write succeeded. No-op (`false`) when the row
   * is no longer the version `writeDocument` returned, so a stamp never describes someone else's write.
   */
  confirmIngest(tenantID: string, documentId: string, rowVersion: string, fingerprint: string, timeoutMs: number): Promise<boolean>;

  /**
   * Bumps `updated_at` of a skipped document, only while it still carries `fingerprint`. `false`: the row
   * changed or is gone since the lookup, so the caller must write. A non-null `expiresAt` also refreshes `expires_at`
   * (a re-remembered note keeps its TTL fresh although its content is unchanged); absent keeps the stored value.
   */
  touchUnchanged(tenantID: string, documentId: string, fingerprint: string, timeoutMs: number, expiresAt?: string | null): Promise<boolean>;
}

export interface Chunker {
  chunk(doc: Document, precomputed?: { codeUnits?: CodeUnit[] }): Chunk[];
}

// -----------------------------------------------------------------------
// CodeAnalysisConfig - a new, small, indexing-internal Deps type (docs/plans/
// plan-code-ast-analysis.md Phase 3, "Ingest-time parse stays on the main
// thread"), NOT a port (there is exactly one implementation shape - plain
// config data, not swappable behavior). Carries the ingest-time
// `CodeParser.parseFile` timeout budget, deliberately separate from Phase
// 4's own batch-job timeout config (own config namespace, architecture rule
// 13): a single-file-per-`IndexDocument`/`ReindexDocument`-call parse is one
// part of an otherwise-fast pipeline, not a bulk operation, so it gets a
// tighter budget (proposed 500,000 microseconds / 500ms) than the batch
// job's looser one. Shared by `IndexDocumentDeps`/`ReindexDocumentDeps`/
// `DocumentIngestServiceDeps` (app/index-document.ts, app/reindex-
// document.ts, app/document-ingest-service.ts) so the composition root wires
// exactly one value into exactly one place - not duplicated per Deps type.
// -----------------------------------------------------------------------
export interface CodeAnalysisConfig {
  ingestTimeoutMicros: number;
}

/** Fallback used only when `codeAnalysisConfig` itself is omitted (every
 * pre-Phase-3 `IndexDocumentDeps`/`ReindexDocumentDeps`/
 * `DocumentIngestServiceDeps` construction, including this repo's own
 * existing unit tests, none of which care about `codeParser` at all) — kept
 * optional, rather than required, specifically so this phase's addition
 * doesn't force an unrelated edit onto every one of those pre-existing call
 * sites (out of this phase's scope). The REAL composition root always wires
 * a real `codeAnalysisConfig` alongside `codeParser` (main.ts's own `code-
 * analysis.config.ts`), so this fallback is never exercised in production —
 * it exists purely so `codeParser` being present without a matching
 * `codeAnalysisConfig` degrades to a sane budget instead of a
 * `.ingestTimeoutMicros` crash on `undefined`. Matches the value
 * `plan-code-ast-analysis.md`'s own Phase 3 text proposes (500,000
 * microseconds / 500ms). */
export const DEFAULT_INGEST_TIMEOUT_MICROS = 500_000;

// -----------------------------------------------------------------------
// Tokenizer - owned by indexing/domain, indexing-INTERNAL (not a
// cross-module *contract* - plan-seams.md's register scope is cross-module
// ports/DTOs only, and this interface itself crosses no boundary). Injected
// into Chunker so token budgeting stays pure domain without importing the
// embedding tokenizer library directly (rules 2/4).
//
// UPDATED (composition-root wiring stage - see that stage's report): the
// concrete adapter (adapters/embedding-tokenizer.ts) wraps embedding/'s
// additive `XenovaTokenCounter` export via the `@knowhow/embedding` barrel,
// rather than loading `@xenova/transformers` a second time directly in this
// module. Reason: embedding/adapters/xenova-embedder.ts's own doc comment
// states it is the ONLY place IN THE `embedding/` MODULE allowed to import
// `@xenova/transformers` (per-module, not repo-wide, since
// packages/reranking/src/adapters/xenova-reranker.ts also has its own,
// separate `@xenova/transformers` import site for its own module -
// code-review finding, fixed 2026-08-13: this comment previously repeated
// the stale repo-wide phrasing) - loading the tokenizer directly here would
// add a second import site WITHIN `embedding/`'s own invariant and violate
// it. Routing through embedding/'s barrel is not a NEW cross-module edge:
// `indexing -> embedding` already exists (tools/module-graph.json) for
// `Embedder`; this is a second import via that same already-legal edge.
// This supersedes this comment's earlier text (written before that wiring
// stage resolved the question).
// -----------------------------------------------------------------------
export interface Tokenizer {
  countTokens(text: string): number;
}

// -----------------------------------------------------------------------
// RaptorStore - owned by indexing/domain, indexing-INTERNAL (not a
// cross-module contract - BuildRaptorTree, Layer 3's own use case
// (plan-phase-5.md "Layer 3 — RAPTOR summaries"), is its only consumer).
// Distinct from DocumentStore: DocumentStore owns the per-document ingest
// write transaction; RaptorStore owns the whole-corpus batch read (every
// chunk's embedding, or every summary embedding at a given prior level) and
// the summaries table's own write. This narrower, purpose-built port is the
// concrete shape the plan's "Load all chunk embeddings (via the existing
// VectorStore/DocumentStore)" instruction takes (architecture rule 14 —
// narrow, purpose-built ports, one per real need) rather than widening
// DocumentStore/VectorStore's existing per-document-write-shaped methods to
// also serve a whole-corpus batch read they were never designed for.
// -----------------------------------------------------------------------
export interface RaptorStore {
  // Every chunk in the tenant's corpus, embedding + its fact_context
  // sensitivity, each contributing itself as its own chunkIds=[id] leaf set —
  // BuildRaptorTree's level-0 input.
  // Chunks of documents stamped `llm_enrichment = false` (container indexing
  // policy, docs/plans/plan-container-indexing-policy.md Phase 3) are NEVER
  // returned: they must not enter clustering or any summarisation prompt.
  loadChunkVectors(tenantID: string): Promise<RaptorMember[]>;

  // How many chunks `loadChunkVectors` withheld for policy this run, for the
  // `excludedByPolicy` operator log line (Phase 3 observability).
  countPolicyExcludedChunks(tenantID: string): Promise<number>;

  // Every summary at the given level, embedding + its own already-recorded
  // max-member sensitivity/chunk_ids — BuildRaptorTree's level>0 input (the
  // recursion step clusters level L's summaries into level L+1).
  loadSummaryVectors(tenantID: string, level: number): Promise<RaptorMember[]>;

  // Persists one new summaries row AND its embeddings row (source_type =
  // 'summary'), in one transaction — mirrors DocumentStore.writeDocument's
  // "own row + its embedding row together" convention. Returns the new row's
  // generated id (unused by BuildRaptorTree itself this phase, but returned
  // for symmetry with every other insert in this file, and so a future stage
  // doesn't need a port signature change to start using it).
  saveSummary(tenantID: string, summary: SummaryWrite): Promise<string>;

  // Deletes every summaries row belonging to tenantID, AND their matching
  // embeddings rows (source_type = 'summary') — `embeddings.source_id`
  // carries no FK (it is polymorphic across chunk/proposition/summary/
  // community), so both tables are cleared explicitly, in one transaction.
  // BuildRaptorTree.execute calls this FIRST, before rebuilding, so a
  // repeated run reflects the current corpus exactly — not the current
  // corpus's summaries UNIONED with every prior run's (spec-indexing.md
  // Goals: "re-running a batch layer ... is safe to do repeatedly" means
  // idempotent-converges, not "only ever additive").
  clearSummaries(tenantID: string): Promise<void>;
}

// -----------------------------------------------------------------------
// ClusterEngine - owned by indexing/domain, indexing-INTERNAL. Wraps RAPTOR's
// UMAP-reduce + GMM-soft-clustering steps (spec-indexing.md Layer 3 steps
// 2-3) behind ONE narrow port so BuildRaptorTree's orchestration (assemble
// clusters -> summarize -> embed -> recurse -> stop) is unit-testable against
// a FAKE clusterer (rule-testing: fakes at ports), without exercising the
// real numeric implementation (umap-js + a hand-rolled GMM/EM routine, see
// adapters/raptor/umap-gmm-cluster-engine.ts) in every orchestration test.
// Soft membership is load-bearing (spec-indexing.md: "a chunk can belong to
// more than one cluster") - the returned clusters are allowed to overlap;
// the port's contract does NOT promise a partition.
// -----------------------------------------------------------------------
export interface ClusterEngine {
  // Soft-clusters `vectors` (parallel array; index i = the i-th input
  // vector). Returns one entry per cluster, each an array of member indices
  // into `vectors` - already thresholded by the engine's own configured
  // membership cutoff (spec-indexing.md gives "e.g. 0.1" as an example
  // starting value; the concrete threshold is an adapter-level config
  // concern, not part of this port's contract). A vector may appear in more
  // than one cluster's member list (soft membership). Never throws for "too
  // few points to cluster meaningfully" - degrades to a single trivial
  // cluster (or `[]` for zero input vectors) instead, per spec-indexing.md's
  // Goals invariant that a layer with insufficient data degrades rather
  // than errors.
  cluster(vectors: number[][]): Promise<number[][]>;
}

// -----------------------------------------------------------------------
// IndexQuery — indexing's SECOND public port (freeze #4,
// docs/plans/plan-phase-4.md; architecture rule 14 — "a module should still
// expose several narrow, purpose-built ports, one per real consumer
// relationship... indexing exposes a separate port each to connectors,
// search, and reconciliation"). A distinct, narrow door from `DocumentIngest`
// above — never add a method there for this; `reconciliation/` (post-MVP)
// gets its own separate port later, never methods added here either.
//
// Definition owned by indexing/domain (architecture rule 3, from indexing's
// side of the boundary); shape fixed by spec-search.md ("IndexQuery —
// indexing's read port, concrete contract"), its consumer's spec, per
// spec-modules.md's assignment. Plain DTOs only (rule 10) — every ref
// crosses as a `{type, id}` pair; the `chunk:<uuid>` prefixed-string
// rendering is mcp-server/'s presentation concern, never indexing's.
//
// Hard filters (tenant_id via RLS, sensitivity vs. accessLevel — narrow-only,
// temporal window vs. asOf, supersession) and base relevance (`baseScore` —
// contract is only "monotone, higher = more relevant") are computed INSIDE
// this port's Postgres implementation, and NOWHERE in search/ — the
// scoring-split boundary (plan-phase-4.md "The scoring split boundary").
// Every ranking SIGNAL (scope, trust tier, epistemic status, staleness,
// environment/region) instead lives in search/domain's RankingPolicy —
// this port only ever RETURNS those fields (as `factContext`), never folds
// them into its own score.
//
// The WHOLE interface froze at Phase 4 (seam M, plan-seams.md) — including
// `resolveEntity`/`neighbors`/`relatedEntitiesFor` (real as of Layer 4,
// Phase 5) and the declared `list*` inventory arm below, which froze
// UNIMPLEMENTED and is IMPLEMENTED here at Phase 6, mirroring Enricher's own
// declare-all-at-freeze pattern (plan-seams.md seam C) — no method added,
// freeze #4 intact.
// -----------------------------------------------------------------------
export interface IndexQuery {
  // Stage 3 of search/'s pipeline. Hard filters + base relevance applied
  // inside; returns candidates WITH fact-context fields so search/ can rank.
  searchCandidates(req: SearchCandidatesRequest): Promise<CandidateHit[]>;

  // Backs GetRef. Same hard filters; a row that fails them returns `null`,
  // indistinguishable from absent — the NOT_FOUND conflation is thereby
  // enforced at the data owner, so search/ cannot leak existence even by bug.
  getDetail(req: GetDetailRequest): Promise<DocumentDetail | ChunkDetail | PropositionDetail | null>;

  // Backs GetRef for `summary:` refs (plan-workstream-4.md A1). Sensitivity
  // hard filter applied inside; absent and filtered both return `null`.
  getAggregateDetail(req: GetAggregateDetailRequest): Promise<SummaryDetail | null>;

  // GetRelated step 1 — resolution. Wired to typed-empty this phase (no
  // `entities` table yet); never throws.
  resolveEntity(req: ResolveEntityRequest): Promise<ResolvedEntity[]>;

  // GetRelated step 2 — traversal (relational at depth 1, GraphStore.traverse
  // at depth > 1). Wired to typed-empty this phase (no `entities`/`links`/AGE
  // yet); never throws.
  neighbors(req: NeighborsRequest): Promise<RelatedEdge[]>;

  // Stage 5 — one BATCHED call for include_related, never N per-hit calls
  // (rule 12). Wired to typed-empty per input ref this phase; never throws.
  relatedEntitiesFor(req: RelatedEntitiesForRequest): Promise<RelatedEntitiesForResult>;

  // Inventory arm — declared here at freeze #4 (seam M); implemented Phase 6
  // (wiki/'s ReconcileStructure, via search/'s Inventory port, is the sole
  // consumer). Paged, hard-filtered (tenant/sensitivity where applicable/
  // temporal/updatedSince), UNRANKED enumeration — see
  // adapters/postgres/pg-index-query.ts's own doc comment for the concrete
  // per-table filter rules.
  listDocuments(req: ListReq): Promise<Page<DocumentSummary>>;
  listEntities(req: ListReq): Promise<Page<EntitySummary>>;
  listSummaries(req: ListReq): Promise<Page<SummaryArtifactSummary>>;
  listCommunities(req: ListReq): Promise<Page<CommunitySummary>>;
  listLinks(req: ListReq): Promise<Page<LinkSummary>>;
}

// -----------------------------------------------------------------------
// ReconciliationSource — indexing's THIRD public port (spec-reconciliation.md,
// decided/implemented; architecture rule 14 — "a module should still expose
// several narrow, purpose-built ports, one per real consumer relationship...
// indexing exposes a separate port each to connectors, search, and
// reconciliation"). A distinct, narrow door from `DocumentIngest`/`IndexQuery`
// above — never add a method there for this; consumed only by
// `reconciliation/app`, never by `search/` or `accounts/` (which get their
// own ports — `IndexQuery` and `ConflictAdmin` respectively).
//
// Definition owned by indexing/domain (architecture rule 3); shape fixed by
// spec-indexing.md's Ports section (copied verbatim from
// spec-reconciliation.md's Ports section, its source spec).
// -----------------------------------------------------------------------
export interface ReconciliationSource {
  // Seed enumeration for the sweep — a paginated walk of this tenant's
  // fact_context ids, most-recently-asserted first, so a bounded per-run page
  // naturally prioritizes fresher facts. Implementation-necessity addition
  // (not in spec-reconciliation.md's original port sketch, which named only
  // findConflictCandidates/getFactWithContent below as reads) — without an
  // enumeration method the sweep has no way to seed findConflictCandidates at
  // all; added as a third ReconciliationSource read, same "Bound the work"
  // goal as the pre-filter (spec-reconciliation.md decision 2).
  listFactIds(req: {
    tenantId: string;
    limit: number;
    cursor?: string;
  }): Promise<{ items: string[]; nextCursor?: string }>;

  // Candidate generation (spec-reconciliation.md decision 1) — vector-
  // similarity lookup against a fact's own embedding; the adapter handles the
  // embedding comparison internally, reconciliation/ never sees a raw
  // vector. fanIn is entity/link reference count to the same subject
  // (GraphRAG Layer 4).
  findConflictCandidates(req: {
    tenantId: string;
    factId: string;
    limit: number;
  }): Promise<Array<{ factId: string; similarity: number; fanIn: number }>>;

  // Fetch full content + context for the LLM judgment call
  // (enrichment/'s ConflictJudge arm).
  getFactWithContent(req: { tenantId: string; factId: string }): Promise<FactWithContent | null>;

  // Pre-filter signal (spec-reconciliation.md decision 2: "any prior
  // unresolved-conflict flag from an earlier run"). True only when this
  // canonical pair already has an ACTIVE, disposition='unresolved'
  // fact_conflicts row — a dismissed row deliberately does not count
  // (decision 7: "A dismissed row is excluded from the pre-filter's 'prior
  // unresolved-conflict flag' signal"). Implementation-necessity addition
  // (2026-08-06, fixing acceptance criterion 6): the original port sketch
  // had no read backing this signal, so reconciliation/app always passed
  // `false` into `scorePreFilterCandidate` — closing that gap here, rather
  // than folding it into `findConflictCandidates`'s return shape, keeps this
  // as a single targeted read the caller invokes per-candidate, the same
  // granularity every other ReconciliationSource read already operates at.
  hasPriorConflictFlag(req: { tenantId: string; factAId: string; factBId: string }): Promise<boolean>;

  // Disposition: supersede. Reuses the existing fact_supersessions write path
  // (spec-modules.md's dependency graph names it "fact_supersessions write
  // port"), detected_by = 'reconciliation'. Also logs a fact_conflicts row
  // (disposition = 'supersede', status = 'active') in the same transaction,
  // so ConflictAdmin.revertResolution below has a record to act on.
  recordSupersession(req: {
    tenantId: string;
    supersedingId: string;
    supersededId: string;
    reasoning: string;
  }): Promise<void>;

  // Disposition: split_scope (spec-reconciliation.md decision 4). Narrow-only
  // — rejects newScopes not a subset of the fact's current scopes; mirrors
  // spec-fact-context.md axis 6's sensitivity narrow-only enforcement.
  // Snapshots the fact's pre-narrowing scopes into the logging fact_conflicts
  // row (previous_scopes) in the same transaction, for revert.
  //
  // `peerFactId` — implementation-necessity addition (2026-08-06 final
  // verification pass), same category as `listFactIds` above: the frozen
  // single-fact-id signature this port originally shipped with
  // (`{ tenantId, factId, newScopes, reasoning }`) has no second fact id to
  // pair with `factId` when writing the logging `fact_conflicts` row, but
  // that row's schema (migrations/0012) requires a genuine PAIR
  // (`CHECK (fact_a_id < fact_b_id)`, both columns `NOT NULL`) — so an
  // adapter built strictly to the frozen signature can update
  // `fact_context.scopes` but can never actually log the row
  // `ConflictAdmin.revertResolution`'s split_scope branch depends on,
  // permanently breaking Delivery phase 5 / acceptance criterion 11 for
  // every split_scope resolution the sweep ever produces. `reconciliation/
  // app`'s caller always has both facts of the pair in hand (`ConflictJudge`'s
  // `scopeNarrowing` output narrows one fact of a two-fact judgment) so
  // supplying the other one costs the caller nothing. `peerFactId` is that
  // other fact's id — used ONLY to canonically order and log the
  // `fact_conflicts` row (`LEAST(factId, peerFactId)`/`GREATEST(...)`,
  // `previous_scopes` = the snapshot before narrowing); it plays no part in
  // the narrow-only validation itself, which still only ever compares
  // `factId`'s own current/new scopes.
  narrowFactScope(req: {
    tenantId: string;
    factId: string;
    peerFactId: string;
    newScopes: string[];
    reasoning: string;
  }): Promise<void>;

  // Disposition: unresolved (spec-reconciliation.md decision 4/5). Idempotent
  // on (factAId, factBId) — a re-run that rediscovers the same unresolved
  // pair does not create a duplicate active row.
  flagConflict(req: {
    tenantId: string;
    factAId: string;
    factBId: string;
    reasoning: string;
  }): Promise<void>;
}

// -----------------------------------------------------------------------
// ConflictAdmin — indexing's FOURTH public port (spec-reconciliation.md
// decision 7, decided/implemented; architecture rule 14). Consumed only by
// accounts/'s management-plane wrappers — deliberately separate from
// ReconciliationSource above, even though both read/write fact_conflicts,
// because a background job and a human admin action are different consumer
// relationships with different failure semantics (one is an at-least-once
// batch writer; the other is a request/response mutation an admin expects to
// succeed or fail synchronously with a specific error).
//
// Definition owned by indexing/domain (architecture rule 3); shape fixed by
// spec-indexing.md's Ports section (copied verbatim from
// spec-reconciliation.md's Ports section, its source spec).
// -----------------------------------------------------------------------
export interface ConflictAdmin {
  // Returns every disposition by default — an admin needs to see automated
  // resolutions to decide whether to revert them, not only pending
  // unresolved flags; status/disposition filters are optional narrowing, not
  // the default view.
  listConflicts(req: {
    tenantId: string;
    disposition?: ConflictDisposition;
    status?: ConflictStatus;
    limit: number;
    cursor?: string;
  }): Promise<{ items: ConflictSummary[]; nextCursor?: string }>;

  // disposition = 'unresolved', status = 'active' only (spec-reconciliation.md
  // decision 7); rejects otherwise (surfaced to the UI as the "already
  // resolved" 409-shaped error).
  dismissConflict(req: { tenantId: string; conflictId: string; note: string }): Promise<void>;

  // disposition = 'supersede' | 'split_scope', status = 'active' only
  // (spec-reconciliation.md decision 7); rejects otherwise. Deletes the
  // fact_supersessions edge, or restores previous_scopes, per disposition —
  // indexing/'s adapter branches on the stored disposition internally.
  revertResolution(req: { tenantId: string; conflictId: string; note: string }): Promise<void>;
}

// -----------------------------------------------------------------------
// EnrichmentLayerConfigResolver — indexing's FIFTH public port
// (docs/plans/plan-improve-code-indexing.md Phase 2; spec-indexing.md
// Amended, "Indexing layers"). Mirrors ReconciliationSource/ConflictAdmin
// above (architecture rule 14 — "a module should still expose several
// narrow, purpose-built ports, one per real consumer relationship... indexing
// exposes a separate port each to connectors, search, and reconciliation"):
// a background ingest read and a human admin read/write are different
// consumer relationships with different failure semantics, even though both
// read/write the SAME `enrichment_layer_config` table (migrations/0016).
//
// Consumed only by indexing/app's IndexDocument/ReindexDocument (Phase 5) —
// never by accounts/app, which gets its own port (EnrichmentLayerConfigAdmin
// below). A resolver failure degrades to the pure defaultEnrichmentLayerConfig
// fallback at the call site (Phase 5) rather than propagating; this port
// itself just reports what it finds.
//
// `language` — added (docs/plans/plan-code-ast-analysis.md Phase 3):
// genuinely OPTIONAL, not a required third parameter (corrected after
// `plan-review` — a required parameter would have broken every existing
// 2-arg call site). Passing it lets a `code` document's language-aware
// default (AST-covered languages default Layer 4 ON) apply; omitting it
// reproduces the exact pre-Phase-3 behavior. `PgEnrichmentLayerConfigStore`
// (the sole real adapter) threads it into `defaultEnrichmentLayerConfig`
// only on its no-override-row branch — an explicit admin override row still
// applies uniformly regardless of language (PRD Decision 8).
// -----------------------------------------------------------------------
export interface EnrichmentLayerConfigResolver {
  resolve(tenantId: string, source: string, language?: string | null): Promise<EnrichmentLayerDefaults>;
}

// -----------------------------------------------------------------------
// EnrichmentLayerConfigAdmin — indexing's SIXTH public port
// (docs/plans/plan-improve-code-indexing.md Phase 2; spec-indexing.md
// Amended, "Indexing layers"). Deliberately separate from
// EnrichmentLayerConfigResolver above, even though both read/write
// `enrichment_layer_config`, per architecture rule 14 — the same
// "different consumer relationship, different port" split
// ReconciliationSource/ConflictAdmin already establish for fact_conflicts.
//
// Consumed only by accounts/app's management-plane wrapper (Phase 3) —
// never by indexing/app's ingest use cases, which get their own narrower
// read-only port above.
// -----------------------------------------------------------------------
export interface EnrichmentLayerConfigView extends EnrichmentLayerDefaults {
  source: string;
  layer2IsDefault: boolean; // true when no override row exists for layer2
  layer4IsDefault: boolean;
}

export interface EnrichmentLayerConfigAdmin {
  get(tenantId: string, source: string): Promise<EnrichmentLayerConfigView>;
  set(
    tenantId: string,
    source: string,
    input: { layer2Enabled?: boolean; layer4Enabled?: boolean },
  ): Promise<EnrichmentLayerConfigView>;
}

// -----------------------------------------------------------------------
// MemoryCostingResolver / MemoryCostingAdmin — per-tenant costing settings for the shared-memory observations job
// (spec-shared-memory.md P4-D1; plan-agent-memory.md Phase 4). Same split as EnrichmentLayerConfigResolver/Admin
// (architecture rule 14): the resolver is the run-time read (the Phase 5 job and the agent-notes TTL seam, bridged at
// the composition root), the admin is read/written by accounts/'s wrapper only. Backed by `memory_costing_settings`
// (migration 0029); no row means the defaults. The resolver fails open: any read error returns the defaults, which
// keep observations off.
// -----------------------------------------------------------------------
export interface MemoryCostingResolver {
  resolve(tenantId: string): Promise<MemoryCostingSettings>;
}

export interface MemoryCostingView extends MemoryCostingSettings, MemoryCostingLastRun {
  /** true when the tenant has no stored row (every value is a default). */
  isDefault: boolean;
}

export interface MemoryCostingAdmin {
  get(tenantId: string): Promise<MemoryCostingView>;
  /** Partial, atomic update; `null` clears a nullable field. Throws MemoryCostingValidationError on a bad patch. */
  set(tenantId: string, patch: MemoryCostingPatch): Promise<MemoryCostingView>;
  /** Deletes the row: back to defaults, last-run figures included. */
  reset(tenantId: string): Promise<MemoryCostingView>;
}

/** The Phase 5 job's write of the read-only last-run fields (P4-D5); never reachable from the admin path. */
export interface MemoryCostingRunRecorder {
  /**
   * Records how a run ended. `stopReason` is a closed snake_case token (a budget stop reason or `completed`), never free
   * text. A tenant with no settings row is left alone (a job only runs for a tenant that stored settings).
   */
  recordRun(tenantId: string, run: { at: Date; stopReason: string; notesProcessed: number }): Promise<void>;
}

// -----------------------------------------------------------------------
// ContainerIndexingPolicyResolver / ContainerIndexingPolicyAdmin — indexing's
// per-container LLM-enrichment policy ports (docs/plans/plan-container-
// indexing-policy.md Phase 1). Split per architecture rule 14: the resolver
// is consumed only by indexing/app's IndexDocument/ReindexDocument (Phase 2);
// the admin port only by accounts/app (Phase 4). Backed by
// `container_indexing_policy` + `tenant_indexing_default` (migrations 0021/
// 0022); resolution order is domain/container-indexing-policy.ts's contract.
// `containerKey` matching is exact, trimmed and case-sensitive (A10).
// -----------------------------------------------------------------------
export interface ContainerIndexingPolicyResolver {
  /**
   * `project`, when given, is the policy of the project that owns the container (plan-project-onboarding.md Phase 4):
   * it sits between the container row and the tenant default, and the container row may then only narrow it (D15).
   */
  resolve(req: { tenantId: string; source: string; containerKey?: string; language?: string | null; project?: PolicyLayer }): Promise<EffectiveIndexingPolicy>;
}

/** A stored override; `null` field = inherit. */
/**
 * Driven port (plan-project-onboarding.md Phase 4): the policy of the project that owns `(source, containerKey)`, or
 * null when no project does. Consumer-owned; the composition root adapts `projects/`'s reader to it (no indexing -> projects
 * import). MUST throw on a read failure — the caller decides whether that fails closed.
 */
export interface ProjectPolicyLookup {
  lookup(tenantId: string, source: string, containerKey: string): Promise<{ llmEnrichment: boolean; layer2Enabled?: boolean; layer4Enabled?: boolean } | null>;
  /** Every container owned by a project whose LLM switch is off; the tenant-default re-stamp must never flip these ON. */
  llmOffContainers(tenantId: string): Promise<readonly { source: string; containerKey: string }[]>;
  /** Every container owned by a project whose LLM switch is on; the project wins over the tenant default, so a default flip to off must never stamp these off. */
  llmOnContainers(tenantId: string): Promise<readonly { source: string; containerKey: string }[]>;
}

export interface ContainerIndexingPolicyView {
  source: string;
  containerKey: string;
  llmEnrichment: boolean | null;
  layer2Enabled: boolean | null;
  layer4Enabled: boolean | null;
  updatedAt: string;
}

/**
 * MERGE semantics (review pass 3 #1): `undefined` = not provided, keep the stored value;
 * `null` = clear to inherit; a boolean = set it.
 */
export interface ContainerIndexingPolicyInput {
  llmEnrichment?: boolean | null;
  layer2Enabled?: boolean | null;
  layer4Enabled?: boolean | null;
}

export interface ContainerIndexingPolicyAdmin {
  get(tenantId: string, source: string, containerKey: string): Promise<ContainerIndexingPolicyView | null>;
  list(tenantId: string): Promise<ContainerIndexingPolicyView[]>;
  /**
   * Merges `input` into the policy row (see ContainerIndexingPolicyInput), then stamps matching
   * documents in bounded batches, SYNCHRONOUSLY under a wall-clock budget; `stampsPending: true`
   * means the budget ran out or a batch failed and re-saving the same policy resumes it. A merge
   * that leaves all three overrides NULL deletes the row and returns `policy: null`. Creating a NEW
   * row beyond MAX_POLICIES_PER_TENANT throws `ContainerPolicyLimitError` (enforced atomically in the store).
   */
  set(
    tenantId: string,
    source: string,
    containerKey: string,
    input: ContainerIndexingPolicyInput,
  ): Promise<{ policy: ContainerIndexingPolicyView | null; stampsPending: boolean }>;
  /**
   * Removes the row; the container inherits the project's choice, else the tenant default, and is re-stamped to it.
   * `restamp: false` only deletes the row and leaves every stamp as it is (used when a project removal orphans the
   * container: the stamps the project made must not widen to the tenant default).
   */
  delete(tenantId: string, source: string, containerKey: string, options?: { restamp?: boolean }): Promise<{ stampsPending: boolean }>;
  /**
   * Re-stamps a container's documents to its effective policy without writing a row (a project's policy edit).
   * LLM-off is stamped strictly in one transaction; LLM-on in budgeted batches (`stampsPending`, re-run resumes).
   */
  restamp(tenantId: string, source: string, containerKey: string): Promise<{ stampsPending: boolean }>;
  getTenantDefault(tenantId: string): Promise<{ llmEnrichmentDefault: boolean }>;
  /** Writes the default first, then re-stamps (bounded batches) every document without a policy row of its own — including legacy container_key NULL rows. */
  setTenantDefault(tenantId: string, llmEnrichmentDefault: boolean): Promise<{ llmEnrichmentDefault: boolean; stampsPending: boolean }>;
  /** Documents indexed before container stamping existed (container_key IS NULL), grouped by source in ONE query; sources with none are absent. */
  countUnstampedBySource(tenantId: string): Promise<Record<string, number>>;
  /** Document count for ONE `(source, containerKey)`. */
  countStampedForContainer(tenantId: string, source: string, containerKey: string): Promise<number>;
  /** Document counts for ONLY the given `(source, containerKey)` pairs (index-friendly match verification). */
  countStampedForContainers(tenantId: string, pairs: Array<{ source: string; containerKey: string }>): Promise<Array<{ source: string; containerKey: string; documentCount: number }>>;
  /**
   * Distinct stamped containers for key suggestions, in (source, key) order, capped at MAX_STAMPED_CONTAINERS
   * (`truncated` = more exist); each `documentCount` is itself capped at 1000, so it is a lower bound.
   */
  listStampedContainers(tenantId: string): Promise<{ containers: Array<{ source: string; containerKey: string; documentCount: number }>; truncated: boolean }>;
}

// IndexingActivityReader — read-only "what is being indexed now" counts for the admin activity
// screen (spec-activity.md). Counts chunks.created_at (rows written), not documents.updated_at.
export interface IndexingActivityCounts {
  chunksLastHour: number;
  chunksLast24h: number;
}

export interface IndexingActivityReader {
  countRecentChunks(tenantId: string, now: Date): Promise<IndexingActivityCounts>;
}

// DocumentCatalog — narrow read port over `documents` for callers that need a count, a point
// lookup or a keyset page for ONE source, never the full ref list (spec-agent-notes.md D7).
// Single-statement SQL only. `authorPrefix` is a literal source_id prefix (e.g. "<uuid>/"), not a pattern.
export interface DocumentCatalogEntry {
  sourceId: string;
  title: string | null;
  visibility: "private" | "org" | "group";
  /** Present only for a `group` row. */
  groupId?: string;
  /** ISO 8601 */
  updatedAt: string;
  /** ISO 8601; present only when the row has an expiry (point reads only; `list` omits it). */
  expiresAt?: string;
}

/** Owner-scoped content read (shared-memory Phase 2 share re-push): the stored body, never the chunks. */
export interface DocumentCatalogContent {
  title: string | null;
  content: string;
  visibility: "private" | "org" | "group";
  groupId?: string;
  /** ISO 8601; present only when the row has an expiry. */
  expiresAt?: string;
}

export interface DocumentCatalogListRequest {
  /** Required (spec-shared-memory.md R5): `null` reads `org` rows only; else org rows plus this owner's own. */
  viewer: string | null;
  /** The viewer's live group ids; required. */
  viewerGroups: readonly string[];
  authorPrefix?: string;
  order: "newest" | "oldest";
  limit: number;
  cursor?: string;
}

export interface DocumentCatalog {
  /** Viewer-scoped count (member-facing). `viewer` is required: `null` counts `org` rows only. */
  count(tenantId: string, source: string, viewer: string | null, viewerGroups: readonly string[], authorPrefix?: string): Promise<number>;
  /** Writer-side count of EVERY row of the source, private included: the tenant cap and the note-count gauge only. Never member-facing. */
  countAll(tenantId: string, source: string, authorPrefix?: string): Promise<number>;
  /** Writer side only (note-count gauge): every live row of one source split by visibility. Never member-facing. */
  countByVisibility(tenantId: string, source: string): Promise<Record<"org" | "private" | "group", number>>;
  exists(tenantId: string, source: string, sourceId: string, viewer: string | null, viewerGroups: readonly string[]): Promise<boolean>;
  /** Point read of one document's title and update time (agent-notes R24); null when absent or not visible to `viewer`. */
  find(tenantId: string, source: string, sourceId: string, viewer: string | null, viewerGroups: readonly string[]): Promise<DocumentCatalogEntry | null>;
  /** Stored title/body of one document; null when absent or not visible to `viewer` (same predicate as `find`). */
  findContent(tenantId: string, source: string, sourceId: string, viewer: string | null, viewerGroups: readonly string[]): Promise<DocumentCatalogContent | null>;
  list(tenantId: string, source: string, req: DocumentCatalogListRequest): Promise<{ items: DocumentCatalogEntry[]; nextCursor?: string }>;
  /**
   * Writer-side (class W): the expiry sweep only. Rows of the source with `expires_at <= now`, oldest expiry first, private
   * included (no viewer), keyset-paged. Returns identity and visibility, never a body. Never member-facing.
   */
  listExpired(tenantId: string, source: string, req: DocumentCatalogExpiredRequest): Promise<{ items: ExpiredDocument[]; nextCursor?: string }>;
  /**
   * Writer-side (class W): the group-note hygiene job only (plan-memory-groups.md G3). Every `group` row of the source, ordered by
   * `(group_id, id)`, keyset-paged, no viewer, no body. Never member-facing.
   */
  listGroupNotes(tenantId: string, source: string, req: { limit: number; cursor?: string }): Promise<{ items: GroupNoteRef[]; nextCursor?: string }>;
}

export interface GroupNoteRef {
  sourceId: string;
  groupId: string;
}

export interface DocumentCatalogExpiredRequest {
  /** ISO 8601: rows whose `expiresAt` is at or before this are returned. */
  now: string;
  limit: number;
  cursor?: string;
}

export interface ExpiredDocument {
  sourceId: string;
  visibility: "private" | "org" | "group";
  /** ISO 8601 */
  expiresAt: string;
}

/**
 * Writer-side (class W) corpus read for the observations job (plan-agent-memory.md Phase 5, P5-D4/D5): every live row of a
 * source, private included, WITH body, keyset-paged oldest update first. Rows with `expires_at <= now()` are excluded in SQL.
 * No viewer is taken: the job has no principal, and the owner comes only from the stored `owner_subject`. Never member-facing.
 */
export interface NoteCorpusEntry {
  sourceId: string;
  title: string | null;
  content: string;
  visibility: "private" | "org" | "group";
  /** `documents.owner_subject`; null for an org row written without one. */
  ownerSubject: string | null;
  /** `documents.group_id`; present only for a `group` row. */
  groupId?: string;
  /** ISO 8601; absent when the row never expires. */
  expiresAt?: string;
  /** ISO 8601 */
  updatedAt: string;
}

export interface NoteCorpusReader {
  listCorpus(tenantId: string, source: string, req: { limit: number; cursor?: string }): Promise<{ items: NoteCorpusEntry[]; nextCursor?: string }>;
}

/** Writer-side (class W): the existing beliefs of source `agent-beliefs`, content included (the evidence-hash header, P5-D4). */
export interface BeliefDocumentLookup {
  listBeliefs(tenantId: string, req: { limit: number; cursor?: string }): Promise<{ items: NoteCorpusEntry[]; nextCursor?: string }>;
}

// HitSourceLookup — public read port (docs/plans/plan-agent-notes.md Phase 4, spec-agent-notes.md R20d). Maps a
// result page's chunk/proposition refs to their parent document's `source`, so search/ can mark hits from an
// unverified source without widening CandidateHit. RLS-bounded; a ref that does not resolve is simply absent.
export interface HitSourceLookupRef {
  type: "chunk" | "proposition";
  id: string;
}

export interface HitSourceLookup {
  /** `visibility` (additive, plan-memory-reflect.md D7): the parent document's visibility, so a caller can tell a private source from an org one. */
  lookup(request: { tenantId: string; viewer: string | null; viewerGroups: readonly string[]; refs: readonly HitSourceLookupRef[] }): Promise<{ ref: HitSourceLookupRef; source: string; visibility?: "private" | "org" | "group"; groupId?: string }[]>;
}

// -----------------------------------------------------------------------
// SourceCoverageReader (docs/specs/spec-mcp-server.md "knowhow_sources"): what is indexed, per (source, container), as
// the CALLER may read it. Consumer-facing read port over `documents`; the caller is a query principal, so every row and
// count is narrowed by the SAME two predicates search uses (the viewer filter and fact sensitivity vs. access level) and
// a source the caller cannot read contributes nothing, not even to a count or to `truncated`.
// -----------------------------------------------------------------------
export interface SourceCoverageRow {
  readonly source: string;
  /** `null`: documents indexed before container stamping existed. */
  readonly containerKey: string | null;
  /** Documents passing the viewer and sensitivity filters (at least one chunk within their access level). Search also drops expired and superseded facts; this count does not, so it can exceed what a default search returns. */
  readonly documentCount: number;
  /** ISO-8601; newest `updated_at` among the counted documents. */
  readonly lastIndexedAt: string;
  /** The effective LLM-enrichment stamp over the counted documents. */
  readonly llmEnrichment: "on" | "off" | "mixed";
}

export interface SourceCoverageRequest {
  readonly tenantId: string;
  readonly accessLevel: Sensitivity;
  readonly viewer: string | null;
  readonly viewerGroups: readonly string[];
  readonly limit: number;
}

export interface SourceCoverageReader {
  /** At most `limit` rows in (source, containerKey) order; `truncated` is computed over readable rows only. */
  list(req: SourceCoverageRequest): Promise<{ rows: SourceCoverageRow[]; truncated: boolean }>;
}
