// Unit tests for ListDocuments (docs/plans/plan-phase-6.md "search/ units":
// "assert the (queryContext, listOpts) -> ListReq mapping is faithful ...
// and Page<T> is returned verbatim, unmodified"). IndexQuery is faked at the
// port boundary (rule-testing rule 4).
import type { DocumentSummary, IndexQuery, ListReq, Page } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";
import { ListDocuments } from "./list-documents.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  scopes: ["project:go"],
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  environment: "production",
  region: "eu",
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
    listDocuments: vi.fn(async () => ({ items: [] })),
    listEntities: vi.fn(),
    listSummaries: vi.fn(),
    listCommunities: vi.fn(),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("ListDocuments", () => {
  it("maps queryContext + listOpts onto IndexQuery.listDocuments' ListReq verbatim", async () => {
    const listDocuments = vi.fn(async () => ({ items: [] }) as Page<DocumentSummary>);
    const indexQuery = fakeIndexQuery({ listDocuments });
    const useCase = new ListDocuments({ indexQuery });
    const listOpts: ListOpts = { limit: 25, cursor: "some-cursor", updatedSince: "2026-01-01T00:00:00Z" };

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
    expect(listDocuments).toHaveBeenCalledWith(expectedRequest);
    expect(listDocuments).toHaveBeenCalledTimes(1);
  });

  it("omits cursor/updatedSince from the ListReq when listOpts doesn't carry them", async () => {
    const listDocuments = vi.fn(async () => ({ items: [] }) as Page<DocumentSummary>);
    const indexQuery = fakeIndexQuery({ listDocuments });
    const useCase = new ListDocuments({ indexQuery });

    await useCase.execute(QUERY_CONTEXT, { limit: 10 });

    expect(listDocuments).toHaveBeenCalledWith({
      tenantId: QUERY_CONTEXT.tenantId,
      viewer: null, viewerGroups: [],
      accessLevel: QUERY_CONTEXT.accessLevel,
      asOf: QUERY_CONTEXT.asOf,
      updatedSince: undefined,
      limit: 10,
      cursor: undefined,
    });
  });

  it("returns IndexQuery.listDocuments' Page<T> verbatim, unmodified", async () => {
    const page: Page<DocumentSummary> = {
      items: [{ id: "d1", title: "A doc", source: "confluence", updatedAt: "2026-07-01T00:00:00Z" }],
      nextCursor: "next-page-cursor",
    };
    const indexQuery = fakeIndexQuery({ listDocuments: vi.fn(async () => page) });
    const useCase = new ListDocuments({ indexQuery });

    const result = await useCase.execute(QUERY_CONTEXT, { limit: 10 });

    expect(result).toBe(page);
  });
});
