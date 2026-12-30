// Unit tests for ListSummaries — see list-documents.test.ts's header comment
// for the shared testing rationale (faithful ListReq mapping + verbatim
// Page<T> passthrough), not repeated per file.
import type { IndexQuery, ListReq, Page, SummaryArtifactSummary } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";
import { ListSummaries } from "./list-summaries.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "confidential",
  includeSuperseded: false,
  includeExpired: false,
};

function fakeIndexQuery(overrides: Partial<IndexQuery> = {}): IndexQuery {
  return {
    searchCandidates: vi.fn(),
    getDetail: vi.fn(),
    resolveEntity: vi.fn(),
    neighbors: vi.fn(),
    relatedEntitiesFor: vi.fn(),
    listDocuments: vi.fn(),
    listEntities: vi.fn(),
    listSummaries: vi.fn(async () => ({ items: [] })),
    listCommunities: vi.fn(),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("ListSummaries", () => {
  it("maps queryContext + listOpts onto IndexQuery.listSummaries' ListReq verbatim", async () => {
    const listSummaries = vi.fn(async () => ({ items: [] }) as Page<SummaryArtifactSummary>);
    const indexQuery = fakeIndexQuery({ listSummaries });
    const useCase = new ListSummaries({ indexQuery });
    const listOpts: ListOpts = { limit: 5, updatedSince: "2026-06-01T00:00:00Z" };

    await useCase.execute(QUERY_CONTEXT, listOpts);

    const expectedRequest: ListReq = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      accessLevel: QUERY_CONTEXT.accessLevel,
      asOf: QUERY_CONTEXT.asOf,
      updatedSince: listOpts.updatedSince,
      limit: listOpts.limit,
      cursor: undefined,
    };
    expect(listSummaries).toHaveBeenCalledWith(expectedRequest);
  });

  it("returns IndexQuery.listSummaries' Page<T> verbatim, unmodified", async () => {
    const page: Page<SummaryArtifactSummary> = {
      items: [{ id: "s1", level: 1, content: "a cluster summary", chunkIDs: ["c1", "c2"] }],
    };
    const indexQuery = fakeIndexQuery({ listSummaries: vi.fn(async () => page) });
    const useCase = new ListSummaries({ indexQuery });

    const result = await useCase.execute(QUERY_CONTEXT, { limit: 10 });

    expect(result).toBe(page);
  });
});
