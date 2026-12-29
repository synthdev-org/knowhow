// Unit tests for ListCommunities — see list-documents.test.ts's header
// comment for the shared testing rationale (faithful ListReq mapping +
// verbatim Page<T> passthrough), not repeated per file.
import type { CommunitySummary, IndexQuery, ListReq, Page } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";
import { ListCommunities } from "./list-communities.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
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
    listSummaries: vi.fn(),
    listCommunities: vi.fn(async () => ({ items: [] })),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("ListCommunities", () => {
  it("maps queryContext + listOpts onto IndexQuery.listCommunities' ListReq verbatim", async () => {
    const listCommunities = vi.fn(async () => ({ items: [] }) as Page<CommunitySummary>);
    const indexQuery = fakeIndexQuery({ listCommunities });
    const useCase = new ListCommunities({ indexQuery });
    const listOpts: ListOpts = { limit: 15, cursor: "c9", updatedSince: "2026-05-01T00:00:00Z" };

    await useCase.execute(QUERY_CONTEXT, listOpts);

    const expectedRequest: ListReq = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      accessLevel: QUERY_CONTEXT.accessLevel,
      asOf: QUERY_CONTEXT.asOf,
      updatedSince: listOpts.updatedSince,
      limit: listOpts.limit,
      cursor: listOpts.cursor,
    };
    expect(listCommunities).toHaveBeenCalledWith(expectedRequest);
  });

  it("returns IndexQuery.listCommunities' Page<T> verbatim, unmodified", async () => {
    const page: Page<CommunitySummary> = {
      items: [{ id: "cm1", level: 0, title: "Billing domain", content: "a community summary", entityIDs: ["e1"] }],
    };
    const indexQuery = fakeIndexQuery({ listCommunities: vi.fn(async () => page) });
    const useCase = new ListCommunities({ indexQuery });

    const result = await useCase.execute(QUERY_CONTEXT, { limit: 10 });

    expect(result).toBe(page);
  });
});
