/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
/* eslint-disable @typescript-eslint/no-redundant-type-constituents -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// GetRef use case (spec-search.md / spec-mcp-server.md "Use-case contracts":
// `GetRef(ref: string, queryContext: QueryContext) -> DocumentDetail |
// ChunkDetail | PropositionDetail | NotFound`). A thin call to
// `IndexQuery.getDetail` — reads are idempotent (architecture rule 12), so a
// single retry on failure is safe; a `null` result maps to the typed
// `NotFound` value, never a thrown error, per rule-testing's "reads are
// idempotent, absence isn't exceptional" framing.
import { detectInjectionWindows, type ScanOptions } from "@knowhow/injection-shapes";
import type { ChunkDetail, DocumentDetail, IndexQuery, PropositionDetail, SummaryDetail } from "@knowhow/indexing";

import { IndexQueryUnavailable, NOT_FOUND, type NotFound } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import type { Ref } from "../domain/ranking-policy.js";
import { bestEffort } from "./annotate-injection.js";
import { parseAggregateRef, parseDetailRef } from "./ref-codec.js";
import { callWithOneRetry } from "./retry.js";
import { lookupSourceMarks, markFor, type UnverifiedMark, type UnverifiedSourcePolicy } from "./source-marking.js";

/** A fetched detail plus the optional R20d marking (present only for an unverified source). */
export type MarkedDetail<T> = T & Partial<UnverifiedMark> & {
  /** plan-rag-gaps-2026-12.md Phase 5: present only when the detector fired (INV-I5). Advisory; absence proves nothing. */
  injectionSuspected?: true;
};

export interface GetRefDeps {
  indexQuery: IndexQuery;
  /** docs/plans/plan-agent-notes.md Phase 4 (R20d); see `SearchDeps.unverifiedSources`. */
  unverifiedSources?: UnverifiedSourcePolicy;
  /** plan-rag-gaps-2026-12.md Phase 5: SEARCH_INJECTION_ANNOTATION_ENABLED (default off). Scans up to `INJECTION_FETCH_SCAN_MAX` characters in cap-sized windows. */
  injectionAnnotationEnabled?: boolean;
  /** Detector seam (defaults to the shared leaf's windowed scan); a throw degrades to no flag (INV-O1). */
  injectionDetector?: (text: string, options?: ScanOptions) => { suspected: boolean; kinds: string[] };
  /** Counting seam (INV-I3). */
  onInjectionScanned?: (characters: number) => void;
  /** Flagged fetch: raw source ("" unknown) and closed kinds. Best-effort. */
  onInjectionSuspected?: (flag: { source: string; kinds: string[] }) => void;
  /** Wall time of the windowed scan of one fetched document, in ms. Best-effort. */
  onInjectionScanDuration?: (surface: "search" | "fetch", durationMs: number) => void;
  /** INV-O1: the detector failed; the fetch still succeeds, unflagged. */
  onAnnotationDegraded?: (annotation: "injection") => void;
}

export class GetRef {
  constructor(private readonly deps: GetRefDeps) {}

  /**
   * Throws `InvalidRefError` for a malformed ref, an unrecognized prefix, or
   * an `entity:` ref (never fetchable via `GetRef`). Throws
   * `IndexQueryUnavailable` if `IndexQuery.getDetail` fails after one
   * immediate retry (spec-search.md degradation table: "propagated typed
   * error"). Otherwise maps the port's `null` — absent or hard-filtered,
   * indistinguishably — to the typed `NotFound` value.
   */
  async execute(
    ref: string,
    queryContext: QueryContext,
  ): Promise<MarkedDetail<DocumentDetail | ChunkDetail | PropositionDetail | SummaryDetail> | NotFound> {
    const aggregateRef = parseAggregateRef(ref);
    if (aggregateRef !== undefined) {
      try {
        const aggregate = await callWithOneRetry(() =>
          this.deps.indexQuery.getAggregateDetail({
            tenantId: queryContext.tenantId,
            ref: aggregateRef,
            accessLevel: queryContext.accessLevel,
            viewer: queryContext.viewer ?? null,
            viewerGroups: queryContext.viewerGroups ?? [],
          }),
        );
        return aggregate === null ? NOT_FOUND : this.annotateInjection(aggregate, "");
      } catch (cause) {
        throw new IndexQueryUnavailable("indexQuery.getAggregateDetail failed", cause);
      }
    }
    const parsedRef = parseDetailRef(ref);

    let detail: DocumentDetail | ChunkDetail | PropositionDetail | null;
    try {
      detail = await callWithOneRetry(() =>
        this.deps.indexQuery.getDetail({
          tenantId: queryContext.tenantId,
          ref: parsedRef,
          accessLevel: queryContext.accessLevel,
          viewer: queryContext.viewer ?? null,
          viewerGroups: queryContext.viewerGroups ?? [],
          asOf: queryContext.asOf,
          includeSuperseded: queryContext.includeSuperseded,
          // GetRef never infers (Decision D3 is Search-only — there is no
          // query TEXT here to infer from, only a ref) — resolves the
          // caller-omitted tri-state (query-context.ts) to a definite
          // boolean itself, same "omitted means false" behavior mcp-server's
          // wire boundary used to apply before A8.2 moved that resolution
          // out of the wire layer.
          includeExpired: queryContext.includeExpired ?? false,
        }),
      );
    } catch (cause) {
      throw new IndexQueryUnavailable("indexQuery.getDetail failed", cause);
    }

    if (detail === null) {
      return NOT_FOUND;
    }
    // A document carries its own `source`; a chunk/proposition resolves its parent document's through the lookup.
    // (Summaries span documents and are never built from LLM-forbidden notes, so they are not marked.)
    let marked: MarkedDetail<typeof detail>;
    let source = "";
    if ("source" in detail) {
      source = detail.source;
      const mark = markFor(this.deps.unverifiedSources, detail.source);
      marked = mark === undefined ? detail : { ...detail, ...mark };
    } else {
      const looked = await this.lookupSource(queryContext.tenantId, queryContext.viewer ?? null, queryContext.viewerGroups ?? [], detail.ref);
      source = looked.sources.get(`${detail.ref.type}:${detail.ref.id}`) ?? "";
      const mark = looked.marks.get(`${detail.ref.type}:${detail.ref.id}`);
      marked = mark === undefined ? detail : { ...detail, ...mark };
    }
    return this.annotateInjection(marked, source);
  }

  /**
   * Marking fails closed (an unmarked agent note must never be returned). When marking is off the lookup only feeds the injection
   * counter's source label, so a failure degrades that label to "" (counted), never the fetch (same posture as `Search.lookupSources`).
   */
  private async lookupSource(tenantId: string, viewer: string | null, viewerGroups: readonly string[], ref: Ref): ReturnType<typeof lookupSourceMarks> {
    const needSources = this.deps.injectionAnnotationEnabled === true && this.deps.onInjectionSuspected !== undefined;
    try {
      return await lookupSourceMarks(this.deps.unverifiedSources, tenantId, viewer, viewerGroups, [ref], needSources);
    } catch (error) {
      if (!needSources || (this.deps.unverifiedSources?.origins.size ?? 0) > 0) throw error;
      console.warn("search: source label lookup degraded to unknown", { annotation: "injection", surface: "fetch", error: error instanceof Error ? error.name : "unknown" });
      try {
        this.deps.onAnnotationDegraded?.("injection");
      } catch {
        // telemetry is best-effort
      }
      return { marks: new Map(), sources: new Map() };
    }
  }

  /** Windowed read-time scan (plan-rag-gaps-2026-12.md Phase 5): annotate only, a throw degrades to unflagged (INV-O1). */
  private annotateInjection<T extends { content: string }>(detail: T, source: string): T | (T & { injectionSuspected: true }) {
    if (this.deps.injectionAnnotationEnabled !== true) return detail;
    const startedAt = performance.now();
    try {
      const detect = this.deps.injectionDetector ?? detectInjectionWindows;
      const onScanned = bestEffort(this.deps.onInjectionScanned);
      const verdict = detect(detail.content, { profile: "annotation", ...(onScanned === undefined ? {} : { onScanned }) });
      try {
        this.deps.onInjectionScanDuration?.("fetch", performance.now() - startedAt);
      } catch {
        // telemetry is best-effort
      }
      if (!verdict.suspected) return detail;
      try {
        this.deps.onInjectionSuspected?.({ source, kinds: verdict.kinds });
        console.info("search.injection_suspected", { surface: "fetch", count: 1, kinds: verdict.kinds });
      } catch {
        // telemetry is best-effort
      }
      return { ...detail, injectionSuspected: true as const };
    } catch (error) {
      console.warn("search: injection annotation degraded to absent", { annotation: "injection", surface: "fetch", error: error instanceof Error ? error.name : "unknown" });
      try {
        this.deps.onAnnotationDegraded?.("injection");
      } catch {
        // telemetry is best-effort
      }
      return detail;
    }
  }
}
