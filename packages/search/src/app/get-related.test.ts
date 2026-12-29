// Unit tests for GetRelated (docs/plans/plan-phase-4.md testing requirements:
// "GetRelated's 0/1/many resolution... against the P3-degraded (empty)
// results"; plan-seams.md seam D's degraded-return distinction).

import type { IndexQuery, NeighborsRequest, ResolvedEntity, ResolveEntityRequest } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { IndexQueryUnavailable, NOT_FOUND } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import { GetRelated } from "./get-related.js";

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
    resolveEntity: vi.fn(async () => []),
    neighbors: vi.fn(async () => []),
    relatedEntitiesFor: vi.fn(async () => ({})),
    listDocuments: vi.fn(),
    listEntities: vi.fn(),
    listSummaries: vi.fn(),
    listCommunities: vi.fn(),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

describe("GetRelated", () => {
  it("0 resolved entities -> NotFound, and neighbors is never called (this phase's degraded default)", async () => {
    const resolveEntity = vi.fn(async () => []);
    const neighbors = vi.fn(async () => []);
    const indexQuery = fakeIndexQuery({ resolveEntity, neighbors });
    const useCase = new GetRelated({ indexQuery });

    const result = await useCase.execute("entity:e1", undefined, 1, undefined, QUERY_CONTEXT);

    expect(result).toBe(NOT_FOUND);
    expect(neighbors).not.toHaveBeenCalled();
  });

  it("1 resolved entity with a resolved-but-EMPTY traversal -> an empty RelatedResult, NOT NotFound (seam D)", async () => {
    const entity: ResolvedEntity = { id: "e1", name: "Acme", type: "organization", metadata: {} };
    const indexQuery = fakeIndexQuery({
      resolveEntity: vi.fn(async () => [entity]),
      neighbors: vi.fn(async () => []),
    });
    const useCase = new GetRelated({ indexQuery });

    const result = await useCase.execute("entity:e1", undefined, 1, undefined, QUERY_CONTEXT);

    expect(result).not.toBe(NOT_FOUND);
    expect(result).toEqual({ entity, related: [] });
  });

  it("1 resolved entity with non-empty neighbors -> RelatedResult carrying every edge", async () => {
    const entity: ResolvedEntity = { id: "e1", name: "Acme", type: "organization", metadata: {} };
    const edges = [
      {
        entity: { id: "e2", name: "Beta", type: "organization" },
        rel: "partner_of",
        weight: 0.9,
        pathDepth: 1,
        factContext: null,
      },
    ];
    const indexQuery = fakeIndexQuery({
      resolveEntity: vi.fn(async () => [entity]),
      neighbors: vi.fn(async () => edges),
    });
    const useCase = new GetRelated({ indexQuery });

    const result = await useCase.execute("entity:e1", undefined, 1, undefined, QUERY_CONTEXT);

    expect(result).toEqual({ entity, related: edges });
  });

  it(">1 resolved entities -> AmbiguousReference carrying every candidate, never guessed", async () => {
    const candidates: ResolvedEntity[] = [
      { id: "e1", name: "Acme", type: "organization", metadata: {} },
      { id: "e2", name: "Acme", type: "person", metadata: {} },
    ];
    const indexQuery = fakeIndexQuery({ resolveEntity: vi.fn(async () => candidates) });
    const useCase = new GetRelated({ indexQuery });

    const result = await useCase.execute("Acme", undefined, 1, undefined, QUERY_CONTEXT);

    expect(result).toEqual({ kind: "AmbiguousReference", candidates });
  });

  it("parses entity:<uuid> into an id selector and a bare name into a name/type selector", async () => {
    const resolveEntity = vi.fn(async () => []);
    const indexQuery = fakeIndexQuery({ resolveEntity });
    const useCase = new GetRelated({ indexQuery });

    await useCase.execute("entity:e1", undefined, 1, undefined, QUERY_CONTEXT);
    const expectedIdSelector: ResolveEntityRequest = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      selector: { id: "e1" },
      accessLevel: QUERY_CONTEXT.accessLevel,
    };
    expect(resolveEntity).toHaveBeenCalledWith(expectedIdSelector);

    await useCase.execute("Acme", "organization", 1, undefined, QUERY_CONTEXT);
    const expectedNameSelector: ResolveEntityRequest = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      selector: { name: "Acme", type: "organization" },
      accessLevel: QUERY_CONTEXT.accessLevel,
    };
    expect(resolveEntity).toHaveBeenCalledWith(expectedNameSelector);
  });

  it("forwards depth/relFilter and every hard-filter QueryContext field verbatim into neighbors", async () => {
    const entity: ResolvedEntity = { id: "e1", name: "Acme", type: "organization", metadata: {} };
    const neighbors = vi.fn(async () => []);
    const indexQuery = fakeIndexQuery({ resolveEntity: vi.fn(async () => [entity]), neighbors });
    const useCase = new GetRelated({ indexQuery });

    await useCase.execute("entity:e1", undefined, 3, ["partner_of"], QUERY_CONTEXT);

    const expectedRequest: NeighborsRequest = {
      viewer: null, viewerGroups: [],
      tenantId: QUERY_CONTEXT.tenantId,
      entityID: "e1",
      depth: 3,
      relFilter: ["partner_of"],
      accessLevel: QUERY_CONTEXT.accessLevel,
      asOf: QUERY_CONTEXT.asOf,
      includeSuperseded: QUERY_CONTEXT.includeSuperseded,
      includeExpired: QUERY_CONTEXT.includeExpired ?? false,
    };
    expect(neighbors).toHaveBeenCalledWith(expectedRequest);
  });

  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A8.2) — GetRelated never infers either (see get-ref.test.ts's
  // identical case) — resolves the caller-omitted tri-state itself.
  it("resolves an omitted (undefined) includeExpired to false before calling IndexQuery.neighbors", async () => {
    const omittedContext: QueryContext = { ...QUERY_CONTEXT, includeExpired: undefined };
    const entity: ResolvedEntity = { id: "e1", name: "Acme", type: "organization", metadata: {} };
    const neighbors = vi.fn(async () => []);
    const indexQuery = fakeIndexQuery({ resolveEntity: vi.fn(async () => [entity]), neighbors });
    const useCase = new GetRelated({ indexQuery });

    await useCase.execute("entity:e1", undefined, 1, undefined, omittedContext);

    const call = vi.mocked(indexQuery.neighbors).mock.calls[0]?.[0];
    expect(call?.includeExpired).toBe(false);
  });

  it("degradation: throws IndexQueryUnavailable when resolveEntity fails after one retry", async () => {
    const resolveEntity = vi.fn(async () => {
      throw new Error("db down");
    });
    const indexQuery = fakeIndexQuery({ resolveEntity });
    const useCase = new GetRelated({ indexQuery });

    await expect(useCase.execute("entity:e1", undefined, 1, undefined, QUERY_CONTEXT)).rejects.toThrow(
      IndexQueryUnavailable,
    );
    expect(resolveEntity).toHaveBeenCalledTimes(2);
  });

  it("degradation: throws IndexQueryUnavailable when neighbors fails after one retry", async () => {
    const entity: ResolvedEntity = { id: "e1", name: "Acme", type: "organization", metadata: {} };
    const neighbors = vi.fn(async () => {
      throw new Error("db down");
    });
    const indexQuery = fakeIndexQuery({ resolveEntity: vi.fn(async () => [entity]), neighbors });
    const useCase = new GetRelated({ indexQuery });

    await expect(useCase.execute("entity:e1", undefined, 1, undefined, QUERY_CONTEXT)).rejects.toThrow(
      IndexQueryUnavailable,
    );
    expect(neighbors).toHaveBeenCalledTimes(2);
  });

  // Phase 5, Layer 4 (this stage) — the additive-not-breaking guarantee,
  // exercised directly: the SAME `GetRelated` instance, constructed from the
  // SAME unmodified class this file already imports, transitions from the
  // Phase-4 degraded default (`resolveEntity` typed-empty, no `entities`
  // table) to a complete result (Phase-5 `entities`/`links` populated) purely
  // because `IndexQuery`'s ANSWERS changed — no branch in `get-related.ts`
  // knows or cares which phase it is. The entity/edge shapes below mirror
  // `PgIndexQuery`'s real output verbatim (same field names/values as
  // `pg-index-query.integration.test.ts`'s "Alice"/"Bob" fixtures — a real
  // `ResolvedEntity`/`RelatedEdge`, not an invented shape), so this is the
  // "targeted unit test using a fake IndexQuery that returns the SHAPE
  // Layer 4c's real implementation actually produces" this stage's brief
  // calls for — search/ owns zero integration tests by design
  // (spec-search.md "Testing implications"; plan-phase-5.md "Testing
  // requirements": "search/ owns zero integration tests — correct, not a
  // gap"), so a real-Postgres-backed test belongs in indexing/'s own suite
  // (already extended by the Layer 4c stage), never here.
  it("the additive-not-breaking guarantee: the SAME GetRelated call goes from Phase-4 NotFound to a real, complete RelatedResult once IndexQuery has Layer-4 data — zero GetRelated code involved in the transition", async () => {
    const alice: ResolvedEntity = { id: "alice-id", name: "Alice", type: "person", metadata: {} };
    const bobEdge = {
      entity: { id: "bob-id", name: "Bob", type: "person" },
      rel: "knows",
      weight: 1,
      pathDepth: 1,
      factContext: null,
    };

    // Phase-4-shaped IndexQuery: entities/links don't exist yet, so
    // resolveEntity is wired to typed-empty (pg-index-query.ts's Phase-4
    // behavior before Layer 4c's real queries replaced the stub).
    const phase4IndexQuery = fakeIndexQuery({ resolveEntity: vi.fn(async () => []) });
    const degradedResult = await new GetRelated({ indexQuery: phase4IndexQuery }).execute(
      "Alice",
      "person",
      1,
      undefined,
      QUERY_CONTEXT,
    );
    expect(degradedResult).toBe(NOT_FOUND);

    // Phase-5-shaped IndexQuery: the exact same GetRelated CLASS (re-imported
    // from the same unmodified get-related.ts), now backed by an IndexQuery
    // that resolves and traverses real data — Layer 4c's real PgIndexQuery
    // resolveEntity/neighbors bodies, not this fake, are what actually
    // produce this shape in production (see pg-index-query.ts +
    // pg-index-query.integration.test.ts's "Layer 4 — resolveEntity"/
    // "neighbors depth 1" suites).
    const phase5IndexQuery = fakeIndexQuery({
      resolveEntity: vi.fn(async () => [alice]),
      neighbors: vi.fn(async () => [bobEdge]),
    });
    const completeResult = await new GetRelated({ indexQuery: phase5IndexQuery }).execute(
      "Alice",
      "person",
      1,
      undefined,
      QUERY_CONTEXT,
    );

    expect(completeResult).not.toBe(NOT_FOUND);
    expect(completeResult).toEqual({ entity: alice, related: [bobEdge] });
  });
});
