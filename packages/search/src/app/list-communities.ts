// ListCommunities — one of the Inventory port's five methods
// (spec-search.md "Inventory port"; plan-phase-6.md "2. search/ Inventory
// port (P4)"). See list-documents.ts's header comment for the full "thin
// pass-through, no business logic beyond DTO mapping, no retry/degradation
// wrapping" rationale shared by all five Inventory methods — not repeated
// per file.
import type { CommunitySummary, IndexQuery, Page } from "@knowhow/indexing";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";

export interface ListCommunitiesDeps {
  indexQuery: IndexQuery;
}

export class ListCommunities {
  constructor(private readonly deps: ListCommunitiesDeps) {}

  async execute(queryContext: QueryContext, listOpts: ListOpts): Promise<Page<CommunitySummary>> {
    return this.deps.indexQuery.listCommunities({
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
