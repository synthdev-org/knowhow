// Unit tests for ListLinks — see list-documents.test.ts's header comment for
// the shared testing rationale (faithful ListReq mapping + verbatim Page<T>
// passthrough), not repeated per file.
import type { IndexQuery, LinkSummary, ListReq, Page } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";
import { ListLinks } from "./list-links.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "restricted",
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
    listCommunities: vi.fn(),
    listLinks: vi.fn(async () => ({ items: [] })),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("ListLinks", () => {
  it("maps queryContext + listOpts onto IndexQuery.listLinks' ListReq verbatim", async () => {
    const listLinks = vi.fn(async () => ({ items: [] }) as Page<LinkSummary>);
    const indexQuery = fakeIndexQuery({ listLinks });
    const useCase = new ListLinks({ indexQuery });
    const listOpts: ListOpts = { limit: 30, cursor: "c42" };

    await useCase.execute(QUERY_CONTEXT, listOpts);

    const expectedRequest: ListReq = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      accessLevel: QUERY_CONTEXT.accessLevel,
      asOf: QUERY_CONTEXT.asOf,
      updatedSince: undefined,
      limit: listOpts.limit,
      cursor: listOpts.cursor,
    };
    expect(listLinks).toHaveBeenCalledWith(expectedRequest);
  });

  it("returns IndexQuery.listLinks' Page<T> verbatim, unmodified", async () => {
    const page: Page<LinkSummary> = {
      items: [
        {
          id: "l1",
          fromRef: { type: "entity", id: "e1" },
          toRef: { type: "entity", id: "e2" },
          rel: "calls",
          weight: 1,
          factContext: null,
        },
      ],
    };
    const indexQuery = fakeIndexQuery({ listLinks: vi.fn(async () => page) });
    const useCase = new ListLinks({ indexQuery });

    const result = await useCase.execute(QUERY_CONTEXT, { limit: 10 });

    expect(result).toBe(page);
  });
});
