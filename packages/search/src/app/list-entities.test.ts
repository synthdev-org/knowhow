// Unit tests for ListEntities — see list-documents.test.ts's header comment
// for the shared testing rationale (faithful ListReq mapping + verbatim
// Page<T> passthrough), not repeated per file.
import type { EntitySummary, IndexQuery, ListReq, Page } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import type { ListOpts } from "./dtos.js";
import { ListEntities } from "./list-entities.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "public",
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
    listEntities: vi.fn(async () => ({ items: [] })),
    listSummaries: vi.fn(),
    listCommunities: vi.fn(),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("ListEntities", () => {
  it("maps queryContext + listOpts onto IndexQuery.listEntities' ListReq verbatim", async () => {
    const listEntities = vi.fn(async () => ({ items: [] }) as Page<EntitySummary>);
    const indexQuery = fakeIndexQuery({ listEntities });
    const useCase = new ListEntities({ indexQuery });
    const listOpts: ListOpts = { limit: 40, cursor: "c1" };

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
    expect(listEntities).toHaveBeenCalledWith(expectedRequest);
  });

  it("returns IndexQuery.listEntities' Page<T> verbatim, unmodified", async () => {
    const page: Page<EntitySummary> = { items: [{ id: "e1", name: "billing-api", type: "service" }] };
    const indexQuery = fakeIndexQuery({ listEntities: vi.fn(async () => page) });
    const useCase = new ListEntities({ indexQuery });

    const result = await useCase.execute(QUERY_CONTEXT, { limit: 10 });

    expect(result).toBe(page);
  });
});
