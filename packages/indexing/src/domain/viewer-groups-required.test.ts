// plan-memory-groups.md G2: `viewerGroups` is REQUIRED on every indexing read request, so a caller cannot forget it and fall back to
// a silent default. Enforced by the compiler (`tsc -b` covers tests); the runtime assertion only keeps the file from being a no-op.
import { describe, expect, expectTypeOf, it } from "vitest";

import type { GetAggregateDetailRequest, GetDetailRequest, ListReq, NeighborsRequest, RelatedEntitiesForRequest, ResolveEntityRequest, SearchCandidatesRequest } from "./dtos.js";
import type { DocumentCatalog, DocumentCatalogListRequest, HitSourceLookup } from "./ports.js";

type Required_<T> = {} extends Pick<T, Extract<"viewerGroups", keyof T>> ? false : "viewerGroups" extends keyof T ? true : false;

describe("viewerGroups is required on every read request type", () => {
  it("DTO requests", () => {
    // negative control: an optional field is reported as not required
    expectTypeOf<Required_<{ viewerGroups?: readonly string[] }>>().toEqualTypeOf<false>();
    expectTypeOf<Required_<{ viewer: string }>>().toEqualTypeOf<false>();
    expectTypeOf<Required_<SearchCandidatesRequest>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<GetDetailRequest>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<GetAggregateDetailRequest>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<ResolveEntityRequest>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<NeighborsRequest>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<RelatedEntitiesForRequest>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<ListReq>>().toEqualTypeOf<true>();
    expectTypeOf<Required_<DocumentCatalogListRequest>>().toEqualTypeOf<true>();
    expect(true).toBe(true);
  });

  it("catalog and hit-source methods take the group set positionally (no optional, no default)", () => {
    expectTypeOf<Parameters<DocumentCatalog["count"]>>().toEqualTypeOf<[tenantId: string, source: string, viewer: string | null, viewerGroups: readonly string[], authorPrefix?: string]>();
    expectTypeOf<Parameters<DocumentCatalog["exists"]>>().toEqualTypeOf<[tenantId: string, source: string, sourceId: string, viewer: string | null, viewerGroups: readonly string[]]>();
    expectTypeOf<Parameters<DocumentCatalog["find"]>>().toEqualTypeOf<[tenantId: string, source: string, sourceId: string, viewer: string | null, viewerGroups: readonly string[]]>();
    expectTypeOf<Parameters<DocumentCatalog["findContent"]>>().toEqualTypeOf<[tenantId: string, source: string, sourceId: string, viewer: string | null, viewerGroups: readonly string[]]>();
    expectTypeOf<Parameters<HitSourceLookup["lookup"]>[0]["viewerGroups"]>().toEqualTypeOf<readonly string[]>();
    expect(true).toBe(true);
  });
});
