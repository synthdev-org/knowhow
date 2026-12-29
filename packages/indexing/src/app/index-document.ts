// IndexDocument use case (plan-phase-2.md "Ingest use cases — IndexDocument";
// this stage's task brief steps a-f). Upsert, idempotent — see class doc.

import type { CodeParser } from "@knowhow/code-analysis";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { parseAssertedAt } from "../domain/asserted-at.js";
import { bucketDedupSource, computeIngestFingerprint, contentSha256, decideDedup } from "../domain/dedup.js";
import type { DedupOutcome, DedupOutcomeDecision, DedupStampOutcome, IndexDocumentInput, IndexDocumentResult } from "../domain/dtos.js";
import type { EffectiveIndexingPolicy } from "../domain/container-indexing-policy.js";
import type { CodeAnalysisConfig, Chunker, ContainerIndexingPolicyResolver, DocumentStore, GraphStore, IngestDedupStore } from "../domain/ports.js";
import { mapInputToDocument } from "./document-mapper.js";
import { buildDocumentWrite, buildEntityExtractionWrite, computeCodeAnalysis, emitLlmSkips, logCodeAnalysisBranch, shouldExtractEntities, stampBlockReason, type DegradeSignal, type LlmSkippedEvent } from "./ingest-pipeline.js";
import { logPolicyDecision, resolveIndexingPolicy } from "./resolve-indexing-policy.js";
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
  /** docs/plans/plan-container-indexing-policy.md Phase 2 — resolved ONCE per `execute()` call, right after `mapInputToDocument`, gating Layers 1, 2 and the Layer 4 LLM path. A resolver failure FAILS CLOSED (all LLM layers off, document stamped `llm_enrichment=false`, never dedup-stamped) — see `resolve-indexing-policy.ts`. */
  containerIndexingPolicyResolver: ContainerIndexingPolicyResolver;
  /** `indexing_llm_skipped_total{layer,reason}` hook, one call per skipped layer per document; a throw is swallowed. */
  onLlmSkipped?: (e: LlmSkippedEvent) => void;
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
  /** plan-workstream-7.md A3: composition-root telemetry callback; a throw is swallowed. */
  onDedupOutcome?: (o: DedupOutcome) => void;
  /** Present iff `INDEXING_SKIP_UNCHANGED` is on. Absent = off; `mode` absent = shadow (never skips). */
  dedup?: { store: IngestDedupStore; chunkerId: string; salt: string; mode?: "shadow" | "enforce" };
}

/** D14: statement_timeout (SQLSTATE 57014) or pg's pool-acquire timeout (no SQLSTATE, message only). */
function isTimeoutError(error: unknown): boolean {
  const e = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  return e?.code === "57014" || e?.name === "TimeoutError" || (typeof e?.message === "string" && e.message.includes("timeout exceeded when trying to connect"));
}

/** plan-workstream-7.md D15: fail-open safety bound for the dedup lookup, not an operator tunable. */
export const DEDUP_STATE_TIMEOUT_MS = 2000;

/**
 * Upserts a document: maps the input, chunks it, enriches + embeds each
 * chunk (degrading to raw content on enrichment failure), derives one
 * `fact_context` row per chunk, then writes the whole bundle in a single
 * `DocumentStore.writeDocument` call. Redelivery of the same
 * `(tenantId, source, sourceID)` is harmless (architecture rule 12).
 * In dedup `enforce` mode an unchanged document is only touched: no chunking,
 * enrichment, embedding, document write or graph write.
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
/** The note sources (notes and derived beliefs) indexing rejects a write without visibility (never default a note to org); private needs an owner. */
const NOTE_SOURCES: ReadonlySet<string> = new Set(["agent-notes", "agent-beliefs"]);
function assertVisibilityValid(input: IndexDocumentInput): void {
  if (NOTE_SOURCES.has(input.source) && input.visibility === undefined) {
    throw new Error("index document: a note-source write requires an explicit visibility");
  }
  if (input.visibility === "private" && !input.ownerSubject) {
    throw new Error("index document: a private document requires ownerSubject");
  }
  // plan-memory-groups.md D6: a `group` row needs its group id, and no other visibility may carry one (the DB checks agree).
  if (input.visibility === "group" && !input.groupId) {
    throw new Error("index document: a group document requires groupId");
  }
  if (input.visibility !== "group" && input.groupId) {
    throw new Error("index document: groupId is only valid with group visibility");
  }
}

interface DedupLookup {
  decision: DedupOutcomeDecision;
  errorClass?: "timeout" | "other";
  fingerprint?: string;
  lookupSeconds: number;
  skippable?: { documentId: string; chunkCount: number };
}

export class IndexDocument {
  constructor(private readonly deps: IndexDocumentDeps) {}

  async execute(input: IndexDocumentInput): Promise<IndexDocumentResult> {
    // (a) Validate assertedAt FIRST — before any other work, including the
    // tenant-usability check below (plan-phase-2.md step (a): "THROW
    // immediately if not, before any other work").
    const assertedAt = parseAssertedAt(input.assertedAt);

    await assertTenantUsable(this.deps.tenantResolver, input.tenantId, "index document");

    assertVisibilityValid(input);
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
    const { codeMetadata, codeAnalysis, durationMs, timedOut } = computeCodeAnalysis(document, this.deps.codeParser, this.deps.codeAnalysisConfig);
    logCodeAnalysisBranch(input.tenantId, document.sourceID, document.format, codeMetadata, this.deps.codeParser, codeAnalysis, durationMs);

    // docs/plans/plan-container-indexing-policy.md Phase 2 — resolved exactly
    // once, after the code-analysis parse (its language feeds the source
    // default). FAILS CLOSED: a resolver error/timeout turns every LLM layer
    // off for this document (enrichment is additive; the next ingest repairs).
    const language = codeMetadata.language ?? null;
    const { policy: layerConfig, unresolved: policyUnresolved } = await resolveIndexingPolicy(this.deps.containerIndexingPolicyResolver, {
      tenantId: input.tenantId,
      source: document.source,
      containerKey: input.containerKey,
      language,
      documentId: document.sourceID,
    });
    logPolicyDecision(input.tenantId, document.source, input.containerKey, layerConfig, policyUnresolved);
    // emitLlmSkips runs in buildAndWrite, AFTER the dedup decision, so a document the dedup step
    // does not carry through to enrichment never counts as an LLM skip (review pass 3 #7).

    // (b)-(e): chunk -> generate ids -> enrich/embed (degrade-safe) ->
    // fact-context -> assemble DocumentWrite, all outside any DB transaction.
    // Fail-open dedup decision; only `enforce` acts on it.
    const dedup = this.deps.dedup;
    const lookup = dedup === undefined ? undefined : await this.dedupLookup(dedup, input, document, layerConfig);
    let decision = lookup?.decision;
    const { fingerprint, skippable } = lookup ?? {};
    let stamp: DedupStampOutcome = "none";

    try {
      if (skippable !== undefined && dedup !== undefined && fingerprint !== undefined) {
        if (await this.touch(dedup.store, input.tenantId, skippable.documentId, fingerprint, input.expiresAt)) {
          decision = "unchanged_skip";
          return { documentId: skippable.documentId, chunksIndexed: skippable.chunkCount };
        }
        decision = "write_touch_missed";
      }
      return await this.buildAndWrite(input, document, layerConfig, codeAnalysis, timedOut, fingerprint, policyUnresolved, (s) => {
        stamp = s;
      });
    } finally {
      this.emitDedupOutcome(decision, stamp, document, lookup);
    }
  }

  private emitDedupOutcome(decision: DedupOutcomeDecision | undefined, stamp: DedupStampOutcome, document: ReturnType<typeof mapInputToDocument>, lookup: DedupLookup | undefined): void {
    if (lookup === undefined || decision === undefined || this.deps.onDedupOutcome === undefined) return;
    try {
      this.deps.onDedupOutcome({
        decision,
        stamp,
        source: bucketDedupSource(document.source),
        ...(lookup.errorClass !== undefined ? { errorClass: lookup.errorClass } : {}),
        contentBytes: Buffer.byteLength(document.content, "utf8"),
        lookupSeconds: lookup.lookupSeconds,
      });
    } catch {
      // telemetry must never fail ingest
    }
  }

  private async dedupLookup(
    dedup: NonNullable<IndexDocumentDeps["dedup"]>,
    input: IndexDocumentInput,
    document: ReturnType<typeof mapInputToDocument>,
    layerConfig: EffectiveIndexingPolicy,
  ): Promise<DedupLookup> {
    const lookupStart = performance.now();
    try {
      const contentHash = contentSha256(document.content);
      const computed = computeIngestFingerprint({
        contentSha256: contentHash,
        format: document.format,
        contextDefaults: input.contextDefaults,
        assertedAt: document.assertedAt,
        embedderModel: this.deps.embedder.model,
        // The effective policy (not resolvedFrom: provenance must not invalidate the stamp).
        // With the master switch off layer4Enabled is always false, yet layer4Requested still decides whether the
        // zero-LLM AST entity path runs, so it must invalidate the stamp (only hashed when off: on-stamps unchanged).
        layerConfig: {
          llmEnrichment: layerConfig.llmEnrichment,
          layer2Enabled: layerConfig.layer2Enabled,
          layer4Enabled: layerConfig.layer4Enabled,
          ...(layerConfig.llmEnrichment ? {} : { layer4Requested: layerConfig.layer4Requested }),
        },
        chunkerId: dedup.chunkerId,
        salt: dedup.salt,
        containerKey: input.containerKey,
        visibility: input.visibility,
        ownerSubject: input.ownerSubject,
        groupId: input.groupId,
        sharedBy: input.sharedBy,
        sharedAt: input.sharedAt,
      });
      const state = await dedup.store.getDedupState(
        input.tenantId,
        document.source,
        document.sourceID,
        { contentSha256: contentHash, title: document.title, sourceUrl: document.sourceUrl, metadata: document.metadata, visibility: input.visibility ?? "org", ownerSubject: input.ownerSubject ?? null, groupId: input.groupId ?? null },
        DEDUP_STATE_TIMEOUT_MS,
      );
      const lookupSeconds = (performance.now() - lookupStart) / 1000;
      const verdict = decideDedup(computed, state);
      const decision: DedupOutcomeDecision = verdict.kind === "unchanged" ? "shadow_would_skip" : `write_${verdict.reason}`;
      return {
        decision,
        fingerprint: computed,
        lookupSeconds,
        ...(dedup.mode === "enforce" && verdict.kind === "unchanged" ? { skippable: verdict } : {}),
      };
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("indexing: ingest dedup lookup failed, indexing normally", {
        tenantId: input.tenantId,
        documentId: document.sourceID,
        error: error instanceof Error ? error.name : "UnknownError",
      });
      return { decision: "error_open", errorClass: isTimeoutError(error) ? "timeout" : "other", lookupSeconds: (performance.now() - lookupStart) / 1000 };
    }
  }

  private async buildAndWrite(
    input: IndexDocumentInput,
    document: ReturnType<typeof mapInputToDocument>,
    layerConfig: EffectiveIndexingPolicy,
    codeAnalysis: ReturnType<typeof computeCodeAnalysis>["codeAnalysis"],
    parseTimedOut: boolean,
    fingerprint: string | undefined,
    policyUnresolved: boolean,
    setStamp: (s: DedupStampOutcome) => void,
  ): Promise<IndexDocumentResult> {
    emitLlmSkips(this.deps.onLlmSkipped, layerConfig, codeAnalysis, policyUnresolved);
    // A timed-out parse may succeed next time, so it must not be stamped.
    const degradeSignal: DegradeSignal = { degraded: parseTimedOut };
    let write = await buildDocumentWrite(document, input.contextDefaults, this.deps, layerConfig, codeAnalysis, degradeSignal);
    // A fail-closed (unresolved) ingest must not downgrade an already-stamped document: keep its stored stamp.
    if (policyUnresolved) write = { ...write, keepStoredStamp: true };

    // Layer 4, additive: same compute-phase, cross-module-call-outside-any-
    // transaction rule as (b)-(e) above — `extractEntities` is an Enricher
    // (cross-module) call, so it completes here, before any DB write begins.
    // Skipped entirely (not called-then-discarded) when layer4 is disabled —
    // same gating rule as Layer 2's buildPropositionWrites skip above. When
    // `codeAnalysis` is non-null, `buildEntityExtractionWrite` takes the
    // static AST-derived path and never calls `this.deps.enricher` at all
    // (docs/plans/plan-code-ast-analysis.md Phase 3, "zero LLM calls").
    // The AST static path (zero LLM calls) is independent of the master switch — see shouldExtractEntities.
    const entityExtraction = shouldExtractEntities(layerConfig, codeAnalysis)
      ? await buildEntityExtractionWrite(write.chunks, document, this.deps, codeAnalysis, degradeSignal)
      : { entities: [], relationships: [] };

    let confirmAfterGraph: string | undefined;
    // Second, separate try/catch (D3): a classifier bug leaves the stamp NULL and is counted `error`.
    if (fingerprint !== undefined) {
      try {
        const reason = stampBlockReason(write, entityExtraction, degradeSignal.degraded, policyUnresolved);
        if (reason === null) {
          write = { ...write, ingestFingerprint: fingerprint };
          setStamp("stamped");
        } else {
          setStamp(reason);
          if (reason === "graph_pending") confirmAfterGraph = fingerprint;
        }
      } catch (error) {
        setStamp("error");
        // eslint-disable-next-line no-console
        console.error("indexing: ingest dedup stamp step failed, writing without a stamp", {
          tenantId: input.tenantId,
          documentId: document.sourceID,
          error: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }

    // (f) One DocumentStore.writeDocument call — the only place the actual
    // persistence transaction happens.
    const { rowVersion, ...result } = await this.deps.documentStore.writeDocument(input.tenantId, write);

    // Layer 4: persist the graph AFTER the relational document/chunk write
    // succeeds — GraphStore.upsertEntities needs the just-generated
    // `documentId` (see this class's own doc comment above).
    if (entityExtraction.entities.length > 0 || entityExtraction.relationships.length > 0) {
      await this.deps.graphStore.upsertEntities(entityExtraction, result.documentId);
    }

    if (confirmAfterGraph !== undefined) {
      setStamp(await this.confirmStamp(input.tenantId, result.documentId, rowVersion, confirmAfterGraph));
    }

    return result;
  }

  /** Fails open: `false` sends the delivery down the full write. */
  private async touch(store: IngestDedupStore, tenantId: string, documentId: string, fingerprint: string, expiresAt?: string | null): Promise<boolean> {
    try {
      return await store.touchUnchanged(tenantId, documentId, fingerprint, DEDUP_STATE_TIMEOUT_MS, ...(expiresAt != null ? [expiresAt] as const : []));
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("indexing: ingest dedup touch failed, indexing normally", { tenantId, documentId, error: error instanceof Error ? error.name : "UnknownError" });
      return false;
    }
  }

  /** Fails open: the stamp stays NULL, so the next delivery writes again. */
  private async confirmStamp(tenantId: string, documentId: string, rowVersion: string, fingerprint: string): Promise<DedupStampOutcome> {
    try {
      if (await this.deps.dedup!.store.confirmIngest(tenantId, documentId, rowVersion, fingerprint, DEDUP_STATE_TIMEOUT_MS)) return "stamped";
      // eslint-disable-next-line no-console
      console.error("indexing: ingest dedup stamp not confirmed, row changed since the write", { tenantId, documentId });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("indexing: ingest dedup stamp confirm failed", { tenantId, documentId, error: error instanceof Error ? error.name : "UnknownError" });
    }
    return "error";
  }
}
