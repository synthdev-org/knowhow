// GetRef use case (spec-search.md / spec-mcp-server.md "Use-case contracts":
// `GetRef(ref: string, queryContext: QueryContext) -> DocumentDetail |
// ChunkDetail | PropositionDetail | NotFound`). A thin call to
// `IndexQuery.getDetail` — reads are idempotent (architecture rule 12), so a
// single retry on failure is safe; a `null` result maps to the typed
// `NotFound` value, never a thrown error, per rule-testing's "reads are
// idempotent, absence isn't exceptional" framing.
import type { ChunkDetail, DocumentDetail, IndexQuery, PropositionDetail, SummaryDetail } from "@knowhow/indexing";

import { IndexQueryUnavailable, NOT_FOUND, type NotFound } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import { parseAggregateRef, parseDetailRef } from "./ref-codec.js";
import { callWithOneRetry } from "./retry.js";

export interface GetRefDeps {
  indexQuery: IndexQuery;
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
  ): Promise<DocumentDetail | ChunkDetail | PropositionDetail | SummaryDetail | NotFound> {
    const aggregateRef = parseAggregateRef(ref);
    if (aggregateRef !== undefined) {
      try {
        const aggregate = await callWithOneRetry(() =>
          this.deps.indexQuery.getAggregateDetail({
            tenantId: queryContext.tenantId,
            ref: aggregateRef,
            accessLevel: queryContext.accessLevel,
          }),
        );
        return aggregate === null ? NOT_FOUND : aggregate;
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

    return detail === null ? NOT_FOUND : detail;
  }
}
