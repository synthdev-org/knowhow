// GetRelated use case (spec-search.md / spec-mcp-server.md "Use-case
// contracts": `GetRelated(entityRef, entityType, depth, relFilter,
// queryContext) -> RelatedResult | AmbiguousReference | NotFound`).
//
// Degraded-return contract (plan-seams.md seam D, DECIDED-by-spec): resolving
// to ZERO entities is `NotFound`; resolving to exactly one entity and then
// traversing to zero neighbors is a valid, EMPTY `RelatedResult` — these are
// two distinctly different degraded shapes, not the same thing. In Phase 4,
// `IndexQuery.resolveEntity` is wired to always return `[]` (no `entities`
// table until Layer 4), so every `GetRelated` call currently resolves to
// `NotFound` — that is this phase's correct, spec-mandated degraded
// behavior, not a bug; the 1-entity and many-entity branches below are still
// fully implemented and unit-tested here against a faked `IndexQuery`.
import type { IndexQuery } from "@knowhow/indexing";

import { ambiguousReference, type AmbiguousReference, IndexQueryUnavailable, NOT_FOUND, type NotFound } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import type { RelatedResult } from "./dtos.js";
import { parseEntitySelector } from "./ref-codec.js";
import { callWithOneRetry } from "./retry.js";

export interface GetRelatedDeps {
  indexQuery: IndexQuery;
}

export class GetRelated {
  constructor(private readonly deps: GetRelatedDeps) {}

  async execute(
    entityRef: string,
    entityType: string | undefined,
    depth: number,
    relFilter: string[] | undefined,
    queryContext: QueryContext,
  ): Promise<RelatedResult | AmbiguousReference | NotFound> {
    const selector = parseEntitySelector(entityRef, entityType);

    let resolved;
    try {
      resolved = await callWithOneRetry(() =>
        this.deps.indexQuery.resolveEntity({
          tenantId: queryContext.tenantId,
          selector,
          // Added (docs/plans/plan-code-ast-analysis.md Phase 3, "Entity
          // sensitivity enforcement") — reuses the same accessLevel already
          // threaded into the neighbors() call below, closing the
          // direct-entity-ref sensitivity bypass this plan's Security review
          // names.
          accessLevel: queryContext.accessLevel,
          viewer: queryContext.viewer ?? null,
          viewerGroups: queryContext.viewerGroups ?? [],
        }),
      );
    } catch (cause) {
      throw new IndexQueryUnavailable("indexQuery.resolveEntity failed", cause);
    }

    // 0 -> NotFound. >1 (bare name ambiguous across entities.type, and no
    // disambiguating type narrowed it to exactly one) -> AmbiguousReference,
    // never guessed. Only exactly 1 proceeds to traversal.
    if (resolved.length === 0) {
      return NOT_FOUND;
    }
    if (resolved.length > 1) {
      return ambiguousReference(resolved);
    }
    const resolvedEntity = resolved[0];

    let related;
    try {
      related = await callWithOneRetry(() =>
        this.deps.indexQuery.neighbors({
          tenantId: queryContext.tenantId,
          entityID: resolvedEntity.id,
          depth,
          relFilter,
          accessLevel: queryContext.accessLevel,
          viewer: queryContext.viewer ?? null,
          viewerGroups: queryContext.viewerGroups ?? [],
          asOf: queryContext.asOf,
          includeSuperseded: queryContext.includeSuperseded,
          // GetRelated never infers either (see get-ref.ts's identical
          // comment) — resolves the caller-omitted tri-state itself.
          includeExpired: queryContext.includeExpired ?? false,
        }),
      );
    } catch (cause) {
      throw new IndexQueryUnavailable("indexQuery.neighbors failed", cause);
    }

    // Resolved-but-empty traversal is a valid empty RelatedResult, never
    // NotFound (seam D).
    return { entity: resolvedEntity, related };
  }
}
