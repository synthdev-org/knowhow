// spec-shared-memory.md R5/R8: the viewer from QueryContext reaches EVERY indexing read call, and a missing viewer is
// passed as null (org-only), never dropped. IndexQuery / HitSourceLookup are faked at the port boundary.
import type { CandidateHit, FactContext, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { GetRef } from "./get-ref.js";
import { GetRelated } from "./get-related.js";
import { ListCommunities } from "./list-communities.js";
import { ListDocuments } from "./list-documents.js";
import { ListEntities } from "./list-entities.js";
import { ListLinks } from "./list-links.js";
import { ListSummaries } from "./list-summaries.js";
import { Search } from "./search.js";
import { lookupSourceMarks, type UnverifiedSourcePolicy } from "./source-marking.js";

const BASE: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };
const WITH_VIEWER: QueryContext = { ...BASE, viewer: "user:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", viewerGroups: [] };
const FACT: FactContext = {
  scopes: [], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
};
const HIT: CandidateHit = { ref: { type: "chunk", id: "c1" }, content: "x", baseScore: 0.9, summary: null, matchedExcerpt: null, factContext: FACT, conflictFlag: null };
const ENTITY = { id: "e1", name: "n", type: "t", metadata: {} };

function fakeIndexQuery(): IndexQuery {
  return {
    searchCandidates: vi.fn(async () => [HIT]),
    getDetail: vi.fn(async () => null),
    getAggregateDetail: vi.fn(async () => null),
    resolveEntity: vi.fn(async () => [ENTITY]),
    neighbors: vi.fn(async () => []),
    relatedEntitiesFor: vi.fn(async () => ({})),
    listDocuments: vi.fn(async () => ({ items: [] })),
    listEntities: vi.fn(async () => ({ items: [] })),
    listSummaries: vi.fn(async () => ({ items: [] })),
    listCommunities: vi.fn(async () => ({ items: [] })),
    listLinks: vi.fn(async () => ({ items: [] })),
  } as unknown as IndexQuery;
}

const viewerOf = (fn: unknown): unknown => (vi.mocked(fn as (...a: unknown[]) => unknown).mock.calls[0]![0] as { viewer: unknown, viewerGroups: [] }).viewer;

describe.each([
  ["a member viewer", WITH_VIEWER, "user:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"],
  ["no viewer", BASE, null],
])("viewer flows to every indexing call (%s)", (_label, ctx, expected) => {
  it("get-ref: getDetail and getAggregateDetail", async () => {
    const indexQuery = fakeIndexQuery();
    await new GetRef({ indexQuery }).execute("chunk:c1", ctx);
    await new GetRef({ indexQuery }).execute("summary:33333333-3333-3333-3333-333333333333", ctx);
    expect(viewerOf(indexQuery.getDetail)).toBe(expected);
    expect(viewerOf(indexQuery.getAggregateDetail)).toBe(expected);
  });

  it("get-related: resolveEntity and neighbors", async () => {
    const indexQuery = fakeIndexQuery();
    await new GetRelated({ indexQuery }).execute("entity:e1", undefined, 1, undefined, ctx);
    expect(viewerOf(indexQuery.resolveEntity)).toBe(expected);
    expect(viewerOf(indexQuery.neighbors)).toBe(expected);
  });

  it("the five inventory lists", async () => {
    const indexQuery = fakeIndexQuery();
    const opts = { limit: 5 };
    await new ListDocuments({ indexQuery }).execute(ctx, opts);
    await new ListEntities({ indexQuery }).execute(ctx, opts);
    await new ListSummaries({ indexQuery }).execute(ctx, opts);
    await new ListCommunities({ indexQuery }).execute(ctx, opts);
    await new ListLinks({ indexQuery }).execute(ctx, opts);
    for (const fn of [indexQuery.listDocuments, indexQuery.listEntities, indexQuery.listSummaries, indexQuery.listCommunities, indexQuery.listLinks]) {
      expect(viewerOf(fn)).toBe(expected);
    }
  });

  it("search: searchCandidates, relatedEntitiesFor and the source-marking lookup", async () => {
    const indexQuery = fakeIndexQuery();
    const lookup = vi.fn(async ({ refs }: { refs: Array<{ type: "chunk" | "proposition"; id: string }> }) => refs.map((ref) => ({ ref, source: "agent-notes" })));
    const unverifiedSources: UnverifiedSourcePolicy = { origins: new Map([["agent-notes", "agent_note"]]), lookup: { lookup } };
    const search = new Search({
      embedder: { embed: vi.fn(async () => [0.1]), dimensions: 1, model: "fake" },
      queryRewriter: { hypotheticalAnswer: vi.fn(async () => "x") } as never,
      indexQuery,
      queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
      rankingPolicy: new RankingPolicy(),
      reranker: { scorePairs: vi.fn(), model: "fake" } as never,
      unverifiedSources,
    });
    await search.execute("q", ctx, { includeRelated: true });
    expect(viewerOf(indexQuery.searchCandidates)).toBe(expected);
    expect(viewerOf(indexQuery.relatedEntitiesFor)).toBe(expected);
    expect(viewerOf(lookup)).toBe(expected);
  });
});

describe("lookupSourceMarks", () => {
  it("passes the viewer it is given to the lookup", async () => {
    const lookup = vi.fn(async () => []);
    const policy: UnverifiedSourcePolicy = { origins: new Map([["agent-notes", "agent_note"]]), lookup: { lookup } };
    await lookupSourceMarks(policy, BASE.tenantId, "user:a", [], [{ type: "chunk", id: "c" }]);
    expect(lookup).toHaveBeenCalledWith({ tenantId: BASE.tenantId, viewer: "user:a", viewerGroups: [], refs: [{ type: "chunk", id: "c" }] });
  });
});
