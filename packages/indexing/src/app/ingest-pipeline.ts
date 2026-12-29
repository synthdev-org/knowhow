// Shared compute-then-persist orchestration used by both IndexDocument and
// ReindexDocument (plan-phase-2.md "Compute-then-persist ordering" — the same
// sequence, over either freshly-fetched or already-stored content). Entirely
// outside any DB transaction (architecture rule 9 — Enricher/Embedder are
// cross-module calls); the caller makes the single `DocumentStore.writeDocument`
// call itself once this returns, so this module has zero DB/adapter dependency.

import type { CodeFileAnalysis, CodeParser, DeclaredSymbol } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";

import { determineCodeAnalysisBranch, type CodeDocumentMetadata } from "../domain/code-analysis-branch.js";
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
import { DEFAULT_INGEST_TIMEOUT_MICROS, type CodeAnalysisConfig, type Chunker } from "../domain/ports.js";
import { assembleEmbeddingPrefix } from "../domain/prefix.js";
import { derivePropositionFactContext } from "../domain/proposition-context.js";

/** docs/plans/plan-code-ast-analysis.md Phase 3, "one parse, two consumers" —
 *  shared by both `IndexDocument`/`ReindexDocument.execute()` (previously
 *  independently duplicated in each, per those files' own comments) since
 *  both call sites take identical inputs (a mapped `Document` plus the same
 *  two optional deps) and have no reason to diverge. Only meaningful for
 *  `document.format === "code"` — `codeAnalysis` is `null` for every other
 *  format, an unsupported language, or a failed parse. */
export function computeCodeAnalysis(
  document: Pick<Document, "format" | "metadata" | "content">,
  codeParser: CodeParser | undefined,
  codeAnalysisConfig: CodeAnalysisConfig | undefined,
  /** Injected so tests never depend on the real clock (rule-testing rule 6)
   * — same injectable-`now()` pattern `resolve-cross-file-edges.ts` already
   * uses. Defaults to the real clock. */
  now?: () => Date,
): { codeMetadata: Partial<CodeDocumentMetadata>; codeAnalysis: CodeFileAnalysis | null; durationMs: number | null; timedOut: boolean } {
  const clock = now ?? (() => new Date());
  const codeMetadata = document.metadata as Partial<CodeDocumentMetadata>;
  const { language, path, repo, branch } = codeMetadata;
  const canParse =
    codeParser !== undefined &&
    document.format === "code" &&
    typeof language === "string" &&
    typeof path === "string" &&
    typeof repo === "string" &&
    typeof branch === "string" &&
    codeParser.supports(language);

  if (!canParse) {
    return { codeMetadata, codeAnalysis: null, durationMs: null, timedOut: false };
  }

  // durationMs (docs/plans/plan-extend-graph.md Phase 3) measures
  // `codeParser.parseFile` SPECIFICALLY — not the surrounding metadata
  // checks above, which are pure/cheap and not the cost this field exists to
  // surface.
  const timeoutMicros = codeAnalysisConfig?.ingestTimeoutMicros ?? DEFAULT_INGEST_TIMEOUT_MICROS;
  const startedAt = clock();
  const codeAnalysis = codeParser.parseFile({
    content: document.content,
    language,
    path,
    repo,
    branch,
    timeoutMicros,
  });
  const durationMs = clock().getTime() - startedAt.getTime();

  // `null` covers both a timeout and permanent failures; only the elapsed time tells them apart.
  const timedOut = codeAnalysis === null && durationMs >= timeoutMicros / 1000;

  return { codeMetadata, codeAnalysis, durationMs, timedOut };
}

/** Per-call branch-outcome log (plan-review observability finding — "invisible until someone
 *  reads code" otherwise), shared by `IndexDocument`/`ReindexDocument.execute()` for the same
 *  DRY reason as `computeCodeAnalysis` above (previously independently duplicated in each). A
 *  no-op for every non-code document — see `determineCodeAnalysisBranch`'s own doc comment for
 *  why "unsupported language"/"parse failed" has no meaning there. */
export function logCodeAnalysisBranch(
  tenantId: string,
  documentId: string,
  format: Document["format"],
  codeMetadata: Partial<CodeDocumentMetadata>,
  codeParser: CodeParser | undefined,
  codeAnalysis: CodeFileAnalysis | null,
  /** `computeCodeAnalysis`'s own `durationMs` for this same call —
   * `null` whenever `codeParser.parseFile` was never actually invoked
   * (non-code document, unsupported language, or no `codeParser`), never
   * `0` used to mean "not applicable" (docs/plans/plan-extend-graph.md
   * Phase 3). */
  durationMs: number | null = null,
): void {
  const branch = determineCodeAnalysisBranch(format, codeMetadata, codeParser, codeAnalysis);
  if (branch === null) return;
  // eslint-disable-next-line no-console
  console.info("indexing: code-analysis branch", {
    tenantId,
    documentId,
    language: codeMetadata.language ?? null,
    branch,
    durationMs,
  });
}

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

/** Out-param set to `degraded = true` when an enabled layer's degrade path ran (plan-workstream-7.md A5). */
export interface DegradeSignal {
  degraded: boolean;
}

/**
 * What the pipeline needs from the resolved indexing policy (plan-container-
 * indexing-policy.md). Structurally satisfied by `EffectiveIndexingPolicy`; the
 * extra fields are optional so a bare `EnrichmentLayerDefaults` (LLM on) still works.
 */
export interface PipelinePolicy extends EnrichmentLayerDefaults {
  /** Master switch; absent = true (today's behaviour). Off => Layers 1/2 and the Layer 4 LLM path never run. */
  llmEnrichment?: boolean;
  /** Layer 2 setting before the master gate; only a layer that would have run counts as an LLM skip. Absent = true. */
  layer2Requested?: boolean;
  /** Layer 4 setting before the master gate; the AST static path (no LLM) keys off it. Absent = `layer4Enabled`. */
  layer4Requested?: boolean;
  /** Which tier decided the master switch, for `indexing_llm_skipped_by_policy_total{tier}`. Absent = source. */
  resolvedFrom?: { llmEnrichment: "container" | "project" | "tenant" | "source-default" };
}

/** A deliberate policy skip is NOT a degrade: no failure log, no degrade signal, no stamp block. */
function llmAllowed(policy: PipelinePolicy): boolean {
  return policy.llmEnrichment !== false;
}

/** Layer 4 runs the LLM path iff `layer4Enabled`; the AST static path (`codeAnalysis` non-null, zero LLM calls) is independent of the master switch. */
export function shouldExtractEntities(policy: PipelinePolicy, codeAnalysis: CodeFileAnalysis | null): boolean {
  return policy.layer4Enabled || (codeAnalysis !== null && (policy.layer4Requested ?? policy.layer4Enabled));
}

export type LlmSkippedLayer = "enrich_chunk" | "propositions" | "entities";

/** One skipped LLM layer; `tier` is the policy tier that switched the LLM off (meaningful for reason=policy). */
export interface LlmSkippedEvent {
  layer: LlmSkippedLayer;
  reason: "policy" | "fail_closed";
  tier: "container" | "project" | "tenant" | "source";
}

/** Layers whose LLM call this document skipped because the policy's master switch is off. */
export function llmSkippedLayers(policy: PipelinePolicy, codeAnalysis: CodeFileAnalysis | null): LlmSkippedLayer[] {
  if (llmAllowed(policy)) return [];
  // Layer 1 always would have run; Layers 2/4 only when they were requested (e.g. slack-style defaults keep them off).
  const layers: LlmSkippedLayer[] = ["enrich_chunk"];
  if (policy.layer2Requested ?? true) layers.push("propositions");
  if (codeAnalysis === null && (policy.layer4Requested ?? true)) layers.push("entities");
  return layers;
}

/** Emits one `onLlmSkipped` per skipped layer; a throwing telemetry callback never fails ingest/reindex. */
export function emitLlmSkips(
  onLlmSkipped: ((e: LlmSkippedEvent) => void) | undefined,
  policy: PipelinePolicy,
  codeAnalysis: CodeFileAnalysis | null,
  unresolved: boolean,
): void {
  if (onLlmSkipped === undefined) return;
  const from = policy.resolvedFrom?.llmEnrichment ?? "source-default";
  const tier = from === "source-default" ? "source" : from;
  for (const layer of llmSkippedLayers(policy, codeAnalysis)) {
    try {
      onLlmSkipped({ layer, reason: unresolved ? "fail_closed" : "policy", tier });
    } catch {
      // telemetry must never fail the pipeline
    }
  }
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
 *
 * `codeAnalysis` (docs/plans/plan-code-ast-analysis.md Phase 3, "one parse,
 * two consumers"): when non-null (the caller's own `codeParser.parseFile`
 * already succeeded for this document), its `.units` are handed to
 * `deps.chunker.chunk` as `precomputed.codeUnits` — `DefaultChunker` then
 * uses them directly instead of running `splitIntoUnits`'s regex heuristic
 * (default-chunker.ts). `null`/omitted preserves today's behavior exactly
 * (`deps.chunker.chunk(document)`, no second argument).
 */
export async function buildDocumentWrite(
  document: Document,
  contextDefaults: ContextDefaults,
  deps: IngestPipelineDeps,
  layerConfig: PipelinePolicy,
  codeAnalysis: CodeFileAnalysis | null = null,
  degradeSignal?: DegradeSignal,
): Promise<DocumentWrite> {
  const generateChunkId = deps.generateChunkId ?? defaultGenerateChunkId;

  const chunksWithIds = deps.chunker
    .chunk(document, codeAnalysis ? { codeUnits: codeAnalysis.units } : undefined)
    .map((chunk) => ({ ...chunk, id: generateChunkId() }));

  const chunks: ChunkWrite[] = [];
  for (const chunk of chunksWithIds) {
    chunks.push(await buildChunkWrite(chunk, document, contextDefaults, deps, layerConfig, degradeSignal));
  }

  return { ...documentFields(document, layerConfig), chunks };
}

/** The document-level columns of a `DocumentWrite` (everything but `chunks`), with the nullable-field defaults applied. */
function documentFields(document: Document, layerConfig: PipelinePolicy): Omit<DocumentWrite, "chunks"> {
  return {
    source: document.source,
    sourceID: document.sourceID,
    sourceUrl: document.sourceUrl,
    title: document.title,
    content: document.content,
    metadata: document.metadata,
    llmEnrichment: llmAllowed(layerConfig),
    ...nullableDocumentFields(document),
    ...(document.expiresAt !== undefined ? { expiresAt: document.expiresAt } : {}),
  };
}

const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

function nullableDocumentFields(document: Document) {
  return {
    containerKey: orNull(document.containerKey),
    visibility: document.visibility ?? "org",
    ownerSubject: orNull(document.ownerSubject),
    groupId: orNull(document.groupId),
    sharedBy: orNull(document.sharedBy),
    sharedAt: orNull(document.sharedAt),
  };
}

async function buildChunkWrite(
  chunk: Chunk & { id: string },
  document: Document,
  contextDefaults: ContextDefaults,
  deps: IngestPipelineDeps,
  layerConfig: PipelinePolicy,
  degradeSignal?: DegradeSignal,
): Promise<ChunkWrite> {
  let embeddingInput = chunk.content;
  let prefixMetadata: Record<string, unknown> = {};

  // Layer 1 gate: policy off => the chunk text never reaches the LLM (raw content embedded, empty prefix metadata).
  if (llmAllowed(layerConfig)) {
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
      if (degradeSignal) degradeSignal.degraded = true;
    }
  }

  const embedding = await deps.embedder.embed(embeddingInput);
  const factContext = deriveFactContext(contextDefaults, document.assertedAt);
  // Layer 2 gate (docs/plans/plan-improve-code-indexing.md Phase 5): when
  // disabled, `buildPropositionWrites` — and therefore
  // `Enricher.extractPropositions` — is NEVER CALLED, not called-then-
  // discarded. The whole point of the gate is to avoid the LLM call itself.
  const propositions = layerConfig.layer2Enabled && llmAllowed(layerConfig)
    ? await buildPropositionWrites(chunk, document, factContext, deps, degradeSignal)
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
  degradeSignal?: DegradeSignal,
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
    if (degradeSignal) degradeSignal.degraded = true;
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
 *
 * `codeAnalysis` (docs/plans/plan-code-ast-analysis.md Phase 3, "Intra-file
 * entity/relationship extraction" — DECIDED): when non-null, branches into
 * `buildStaticEntityExtractionWrite` below — a STATIC path built directly
 * from the already-computed `CodeFileAnalysis`, which never references
 * `deps.enricher`/calls the LLM at all, closing the "zero LLM calls"
 * requirement structurally (this is a different code path entirely, not a
 * conditional inside the loop below). `null`/omitted (every non-AST-covered
 * document, or an AST-covered one whose parse failed) runs the existing
 * per-chunk `deps.enricher.extractEntities` loop exactly as it does today —
 * unchanged code, not new code with a condition bolted on.
 */
export async function buildEntityExtractionWrite(
  chunks: ChunkWrite[],
  document: Document,
  deps: IngestPipelineDeps,
  codeAnalysis: CodeFileAnalysis | null = null,
  degradeSignal?: DegradeSignal,
): Promise<EntityExtractionWrite> {
  if (codeAnalysis) {
    return buildStaticEntityExtractionWrite(chunks, codeAnalysis);
  }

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

  const absorb = (
    extraction: Awaited<ReturnType<typeof deps.enricher.extractEntities>>,
    chunk: ChunkWrite,
  ): void => {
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
  };

  for (const chunk of chunks) {
    try {
      const extraction = await deps.enricher.extractEntities(chunk.content, document.tenantId);

      absorb(extraction, chunk);
    } catch (error) {
      // Degrade path: this chunk contributes no entities/relationships.
      // Never fails the whole IndexDocument/ReindexDocument call — but must
      // be observable (see buildChunkWrite's identical rationale above).
      logEnrichmentFailure("extractEntities", document, chunk.id, error);
      if (degradeSignal) degradeSignal.degraded = true;
    }
  }

  return { entities, relationships };
}

/**
 * The static, zero-LLM-call entity/relationship extraction path
 * (docs/plans/plan-code-ast-analysis.md Phase 3, "Intra-file entity/
 * relationship extraction"). Builds `entities`/`relationships` directly from
 * `codeAnalysis.units[].symbol` — no `Enricher` involved.
 *
 * - Every `DeclaredSymbol` becomes ONE `entities` row (`type: 'symbol'`,
 *   `name: qualifiedName`) — already unique per real declaration
 *   (spec-code-ast-analysis.md "Entity identity"), so no `(type, name)`
 *   dedup pass is needed the way the LLM path above needs one.
 * - Every declared symbol ALSO gets a `defined_in` edge to a `type: 'file'`
 *   entity anchoring this document, named the same
 *   `${repo}:${branch}:${path}` prefix every symbol's own `qualifiedName`
 *   already carries (before its `#symbolPath` suffix) — derived from the
 *   first symbol's own `qualifiedName` rather than re-reading
 *   `document.metadata` a second time, so this function has exactly one
 *   source of truth for repo/branch/path (whatever the parser itself used).
 *   No file entity (and therefore no `defined_in` edges) is created when
 *   there are no declared symbols at all (an imports-only file) — nothing to
 *   anchor.
 * - Every `localCalls` entry resolved to another declared symbol IN THIS
 *   FILE (matched by bare name — `DeclaredSymbol.localCalls`'s own contract)
 *   becomes a `calls` edge; an unresolved local call is dropped, never
 *   guessed at (spec-code-ast-analysis.md "never invent a fact"). A bare
 *   name shared by more than one declared symbol in the same file (a real
 *   but rare ambiguity — e.g. two classes each declaring an identically
 *   named method) resolves to whichever declaration was encountered FIRST,
 *   same "first binding wins" convention `TreeSitterCodeParser`'s own
 *   import-resolution already uses for an analogous ambiguity.
 * - Every entity — symbol AND file alike — carries `metadata: {
 *   sourceSensitivity }`, the SAME sensitivity value already used to derive
 *   this document's own chunk-level `factContext.sensitivity` (`chunks[0]`
 *   — every chunk of one document shares the identical `factContext`,
 *   since `deriveFactContext` depends only on document-level
 *   `contextDefaults`/`assertedAt`, never chunk content, so any chunk's
 *   `factContext` is representative). This closes the direct-entity-ref
 *   sensitivity-bypass gap (this plan's Security review; consumed by
 *   `pg-index-query.ts`'s `resolveEntity` sensitivity filter).
 * - Every relationship's `factContext` is `{ epistemicStatus: 'stated',
 *   ...inherited chunk defaults }`, built via the SAME
 *   `derivePropositionFactContext` helper the LLM path above already uses
 *   (PRD Decision 6 — no LLM prompt exists to have inferred anything
 *   richer, so there is nothing to overlay beyond the required
 *   `epistemicStatus`).
 *
 * Returns `{ entities: [], relationships: [] }` when there is nothing to
 * anchor against (no declared symbols, or — defensively — no chunks at all,
 * which should not happen whenever `codeAnalysis.units` is non-empty, since
 * `packUnits` always produces at least one chunk from at least one non-empty
 * unit).
 */
function buildStaticEntityExtractionWrite(chunks: ChunkWrite[], codeAnalysis: CodeFileAnalysis): EntityExtractionWrite {
  const symbols = codeAnalysis.units
    .map((unit) => unit.symbol)
    .filter((symbol): symbol is DeclaredSymbol => symbol !== undefined);

  if (symbols.length === 0 || chunks.length === 0) {
    return { entities: [], relationships: [] };
  }

  const chunkFactContext = chunks[0]!.factContext;
  const sourceSensitivity = chunkFactContext.sensitivity;

  const symbolEntity = (symbol: DeclaredSymbol): EntityExtractionEntityWrite => ({
    type: "symbol",
    name: symbol.qualifiedName,
    metadata: { sourceSensitivity },
  });

  const relationshipFactContext = (): FactContextWrite => derivePropositionFactContext(chunkFactContext, { epistemicStatus: "stated" });

  // Derived from the first symbol's own qualifiedName (`${repo}:${branch}:${path}#${symbolPath}`)
  // rather than re-reading document.metadata — see this function's doc comment.
  const firstQualifiedName = symbols[0]!.qualifiedName;
  const fileEntityName = firstQualifiedName.slice(0, firstQualifiedName.indexOf("#"));
  const fileEntity: EntityExtractionEntityWrite = { type: "file", name: fileEntityName, metadata: { sourceSensitivity } };

  // First declaration to bind a given bare name wins a `localCalls`
  // ambiguity — see this function's doc comment.
  const symbolByBareName = new Map<string, DeclaredSymbol>();
  for (const symbol of symbols) {
    if (!symbolByBareName.has(symbol.name)) {
      symbolByBareName.set(symbol.name, symbol);
    }
  }

  const entities: EntityExtractionEntityWrite[] = [fileEntity];
  const relationships: EntityExtractionRelationshipWrite[] = [];

  for (const symbol of symbols) {
    entities.push(symbolEntity(symbol));

    relationships.push({
      fromEntity: symbolEntity(symbol),
      toEntity: fileEntity,
      rel: "defined_in",
      factContext: relationshipFactContext(),
    });

    for (const calleeName of symbol.localCalls) {
      const callee = symbolByBareName.get(calleeName);
      if (!callee) continue; // unresolved local call — dropped, never guessed at.
      relationships.push({
        fromEntity: symbolEntity(symbol),
        toEntity: symbolEntity(callee),
        rel: "calls",
        factContext: relationshipFactContext(),
      });
    }
  }

  return { entities, relationships };
}

export type StampBlockReason = "policy_unresolved" | "degraded" | "supersession_pending" | "graph_pending";

/**
 * Ingest-dedup stamp classification (docs/plans/plan-workstream-7.md A5, D4). The ONLY classifier:
 * returns `null` iff the ingest is provably complete so its fingerprint may be persisted; else the
 * first applicable reason in fixed precedence `policy_unresolved` > `degraded` > `supersession_pending` > `graph_pending`.
 * Decided before the write: `degraded` is supplied by the caller (an enabled layer's degrade path
 * ran), a `supersedesRef` anywhere (proposition or relationship) means a late target could still
 * link, and any extracted entity/relationship needs the post-commit graph write that can fail.
 */
export function stampBlockReason(
  write: Pick<DocumentWrite, "chunks">,
  entityExtraction: EntityExtractionWrite,
  degraded: boolean,
  /** Policy resolution failed and the ingest failed closed: never dedup-stamp it (the next ingest must re-resolve). */
  policyUnresolved = false,
): StampBlockReason | null {
  if (policyUnresolved) {
    return "policy_unresolved";
  }
  if (degraded) {
    return "degraded";
  }
  const hasPropositionRef = write.chunks.some((chunk) => chunk.propositions.some((p) => p.supersedesRef !== undefined));
  const hasRelationshipRef = entityExtraction.relationships.some((r) => r.supersedesRef !== undefined);
  if (hasPropositionRef || hasRelationshipRef) {
    return "supersession_pending";
  }
  if (entityExtraction.entities.length > 0 || entityExtraction.relationships.length > 0) {
    return "graph_pending";
  }
  return null;
}
