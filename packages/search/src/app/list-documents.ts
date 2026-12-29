// ListDocuments — one of the Inventory port's five methods (spec-search.md
// "Inventory port"; plan-phase-6.md "2. search/ Inventory port (P4)"). A
// THIN pass-through to `IndexQuery`'s already-declared (freeze #4)
// `listDocuments` inventory-arm method — maps `(queryContext, listOpts)`
// onto its `ListReq` shape and returns its `Page<T>` verbatim. NO business
// logic beyond this mapping (deliberately — this port's shape never
// depended on whether `spec-wiki.md` shipped at all, and stays independent
// of it now that it has). No retry/degradation wrapping either, unlike
// `Search`/`GetRef`/`GetRelated` above — those wrap `IndexQuery` failures in
// typed errors because THEY are the query arm's own business logic; here
// the explicit instruction is "no business logic beyond DTO mapping", so a
// failed `IndexQuery.listDocuments` call propagates to the caller (`wiki/`'s
// `ReconcileStructure`, out of this slice's scope) unchanged, for it to
// handle as its own cross-module port call (architecture rule 12).
import type { DocumentSummary, IndexQuery, Page } from "@knowhow/indexing";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";

export interface ListDocumentsDeps {
  indexQuery: IndexQuery;
}

export class ListDocuments {
  constructor(private readonly deps: ListDocumentsDeps) {}

  async execute(queryContext: QueryContext, listOpts: ListOpts): Promise<Page<DocumentSummary>> {
    return this.deps.indexQuery.listDocuments({
      tenantId: queryContext.tenantId,
      accessLevel: queryContext.accessLevel,
      viewer: queryContext.viewer ?? null,
      viewerGroups: queryContext.viewerGroups ?? [],
      asOf: queryContext.asOf,
      updatedSince: listOpts.updatedSince,
      limit: listOpts.limit,
      cursor: listOpts.cursor,
    });
  }
}
