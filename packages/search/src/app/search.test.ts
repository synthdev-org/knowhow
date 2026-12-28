// Unit tests for Search (spec-search.md "The Search pipeline";
// docs/plans/plan-phase-4.md "B."/"E."). 100% unit against faked
// Embedder/QueryRewriter/IndexQuery (rule-testing rule 4); QueryPlanner and
// RankingPolicy are real instances (pure domain types this module owns
// outright), never faked.

import type { Embedder } from "@knowhow/embedding";
import type { InferredQueryContext, QueryRewriter } from "@knowhow/enrichment";
import type { CandidateHit, FactContext, IndexQuery, SearchCandidatesRequest } from "@knowhow/indexing";
import { RerankerCapacityExceededError, type Reranker } from "@knowhow/reranking";
import { describe, expect, it, vi } from "vitest";

import { computeFilterHash, decodeCursor, encodeCursor, InvalidCursorError } from "../domain/cursor.js";
import { SearchUnavailable } from "../domain/degradation.js";
import { toHardFilterContext, type QueryContext } from "../domain/query-context.js";
import { type QueryClassification, type QueryClassifier, QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy, type RankingContext } from "../domain/ranking-policy.js";
import { SEARCH_OVERFETCH_CAP, SEARCH_OVERFETCH_FACTOR, SEARCH_OVERFETCH_FLOOR } from "./overfetch.js";
import {
  buildSearchSourceTypes,
  DEFAULT_SEARCH_SOURCE_TYPES,
  readSearchSourceTypesFromEnv,
  RERANK_CAPACITY_RETRY_DELAY_MS,
  Search,
  type SearchDeps,
} from "./search.js";

const VECTOR_384 = new Array(384).fill(0).map((_, i) => (i % 7) / 10);
const HYDE_VECTOR_384 = new Array(384).fill(0).map((_, i) => (i % 5) / 10);

const FULL_QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  scopes: ["project:go", "group:platform"],
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  environment: "production",
  region: "eu",
  includeSuperseded: true,
  includeExpired: true,
};

// Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md) — "no
// caller context" the way a real agent that doesn't pass include_expired/
// components at all would look once mcp-server's A8.2 tri-state threading
// reaches search/app: `includeExpired`/`components` both OMITTED (not
// `false`/`[]`), the caller-omitted state inference is allowed to widen.
const NO_CALLER_CONTEXT: QueryContext = {
  tenantId: "22222222-2222-2222-2222-222222222222",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
};

const BASE_FACT_CONTEXT: FactContext = {
  scopes: ["global"],
  assertedAt: "2026-01-01T00:00:00Z",
  effectiveFrom: null,
  effectiveUntil: null,
  recurrence: null,
  epistemicStatus: "stated",
  trustTier: 1,
  sensitivity: "internal",
  environment: null,
  region: null,
  components: [],
};

function candidateHit(overrides: Partial<CandidateHit> & { ref: CandidateHit["ref"] }): CandidateHit {
  return {
    content: "some content",
    baseScore: 0.5,
    summary: null,
    matchedExcerpt: null,
    factContext: BASE_FACT_CONTEXT,
    conflictFlag: null,
    ...overrides,
  };
}

// The cursor codec packs vectors as float32 (domain/cursor.ts), so a
// roundtripped vector loses precision relative to the original JS
// float64 array — same reason domain/cursor.test.ts asserts with
// `toBeCloseTo` rather than `toEqual`.
function expectVectorCloseTo(actual: number[], expected: number[]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 5));
}

function fixedClassifier(overrides: Partial<QueryClassification> = {}): QueryClassifier {
  return {
    classify: () => ({ isSymbolLike: false, isQuestionShaped: false, ...overrides }),
  };
}

function fakeEmbedder(vector: number[] = VECTOR_384): Embedder & { embed: ReturnType<typeof vi.fn> } {
  return {
    embed: vi.fn(async () => vector),
    dimensions: 384,
    model: "fake-embedder-v1",
  };
}

function fakeQueryRewriter(
  answer = "a hypothetical answer",
  inferredContext?: InferredQueryContext,
): QueryRewriter & {
  hypotheticalAnswer: ReturnType<typeof vi.fn>;
} {
  return {
    hypotheticalAnswer: vi.fn(async () => (inferredContext === undefined ? { answer } : { answer, inferredContext })),
  };
}

// Default fake used by every test that doesn't opt into reranking
// (`rerankEnabled` unset): scorePairs must never be called in that state,
// so it throws if it ever is (an assertion-by-construction, same posture as
// synthesize-answer.test.ts's own unrelated-fixtures reranker fake).
function fakeReranker(overrides: Partial<Reranker> = {}): Reranker & { scorePairs: ReturnType<typeof vi.fn> } {
  return {
    scorePairs: vi.fn(async () => {
      throw new Error("reranker.scorePairs must not be called with rerankEnabled unset");
    }),
    model: "fake-reranker-v1",
    ...overrides,
  } as Reranker & { scorePairs: ReturnType<typeof vi.fn> };
}

function fakeIndexQuery(overrides: Partial<IndexQuery> = {}): IndexQuery {
  return {
    searchCandidates: vi.fn(async () => []),
    getDetail: vi.fn(),
    resolveEntity: vi.fn(),
    neighbors: vi.fn(),
    relatedEntitiesFor: vi.fn(async () => ({})),
    listDocuments: vi.fn(),
    listEntities: vi.fn(),
    listSummaries: vi.fn(),
    listCommunities: vi.fn(),
    listLinks: vi.fn(),
    ...overrides,
  } as unknown as IndexQuery;
}

function makeSearch(overrides: Partial<SearchDeps> & { indexQuery?: IndexQuery } = {}) {
  const embedder = overrides.embedder ?? fakeEmbedder();
  const queryRewriter = overrides.queryRewriter ?? fakeQueryRewriter();
  const indexQuery = overrides.indexQuery ?? fakeIndexQuery();
  const queryPlanner = overrides.queryPlanner ?? new QueryPlanner(fixedClassifier());
  const rankingPolicy = overrides.rankingPolicy ?? new RankingPolicy();
  const reranker = overrides.reranker ?? fakeReranker();

  const search = new Search({
    embedder,
    queryRewriter,
    indexQuery,
    queryPlanner,
    rankingPolicy,
    reranker,
    ...overrides,
  });
  return { search, embedder, queryRewriter, indexQuery, queryPlanner, rankingPolicy, reranker };
}

describe("Search — faithful propagation", () => {
  it("passes every hard-filter QueryContext field into searchCandidates unchanged", async () => {
    const { search, indexQuery } = makeSearch({
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })), // raw path, no HyDE
    });

    await search.execute("IndexQuery.searchCandidates()", FULL_QUERY_CONTEXT, { limit: 20 });

    const expectedRequest: SearchCandidatesRequest = {
      viewer: null,
      tenantId: FULL_QUERY_CONTEXT.tenantId,
      vector: VECTOR_384,
      queryText: "IndexQuery.searchCandidates()",
      sourceTypes: ["chunk", "proposition"],
      accessLevel: FULL_QUERY_CONTEXT.accessLevel,
      asOf: FULL_QUERY_CONTEXT.asOf,
      includeSuperseded: FULL_QUERY_CONTEXT.includeSuperseded,
      includeExpired: FULL_QUERY_CONTEXT.includeExpired ?? false,
      includePastExpired: false,
      limit: 20 * SEARCH_OVERFETCH_FACTOR,
    };
    expect(indexQuery.searchCandidates).toHaveBeenCalledWith(expectedRequest);
  });
});

describe("Search — P2 (Layer 2, plan-phase-5.md): proposition candidates are requested by default", () => {
  it("requests 'proposition' alongside 'chunk' in searchCandidates.sourceTypes without an explicit override", async () => {
    const { search, indexQuery } = makeSearch();

    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 10 });

    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.sourceTypes).toEqual(["chunk", "proposition"]);
  });

  it("still honors an explicit sourceTypes override (search/-internal config, not hardcoded)", async () => {
    const { search, indexQuery } = makeSearch({ sourceTypes: ["chunk"] });

    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 10 });

    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.sourceTypes).toEqual(["chunk"]);
  });
});

describe("Search — overfetch", () => {
  it("requests limit x overfetch factor, not just limit", async () => {
    const { search, indexQuery } = makeSearch();
    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 10 });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.limit).toBe(10 * SEARCH_OVERFETCH_FACTOR);
  });

  it("clamps the overfetch budget to the floor for a very small limit", async () => {
    const { search, indexQuery } = makeSearch();
    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.limit).toBe(SEARCH_OVERFETCH_FLOOR);
  });

  it("clamps the overfetch budget to the cap for a very large limit", async () => {
    const { search, indexQuery } = makeSearch();
    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1000 });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.limit).toBe(SEARCH_OVERFETCH_CAP);
  });

  // These three use a truthy, non-default deps override so a `??` -> `&&`
  // mutation is distinguishable: `&&` on a truthy left operand returns the
  // RIGHT (default) operand instead of the left (configured) one, silently
  // discarding the override.
  it("uses a configured overfetchFactor override instead of the default", async () => {
    const { search, indexQuery } = makeSearch({ overfetchFactor: 2 });
    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 100 });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.limit).toBe(200); // 100 * 2, not 100 * SEARCH_OVERFETCH_FACTOR (500, then capped)
  });

  it("uses a configured overfetchFloor override instead of the default", async () => {
    const { search, indexQuery } = makeSearch({ overfetchFloor: 80 });
    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 10 });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.limit).toBe(80); // 10 * 5 = 50, floor-clamped to the override 80, not the default 50
  });

  it("uses a configured overfetchCap override instead of the default", async () => {
    const { search, indexQuery } = makeSearch({ overfetchCap: 30 });
    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1000 });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.limit).toBe(30); // 1000 * 5 = 5000, cap-clamped to the override 30, not the default 500
  });
});

describe("Search — raw path", () => {
  it("embeds the raw query directly and never calls QueryRewriter", async () => {
    const { search, embedder, queryRewriter } = makeSearch({
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    const result = await search.execute("getUserById", FULL_QUERY_CONTEXT);

    expect(embedder.embed).toHaveBeenCalledWith("getUserById");
    expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
    expect(result.plan).toEqual({
      strategy: "raw",
      hydeFallback: false,
      rerank: { applied: false, fallback: false },
      inference: { outcome: "nothing", widened: false, componentsApplied: false },
    });
  });
});

describe("Search — noQueryRewrite", () => {
  it("embeds the raw query and never calls QueryRewriter even for a HyDE-eligible query", async () => {
    const { search, embedder, queryRewriter } = makeSearch({
      queryRewriter: fakeQueryRewriter("hypothetical text"),
      inferQueryContext: true,
    });

    await search.execute("How do I reset my password?", FULL_QUERY_CONTEXT, { noQueryRewrite: true });

    expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
    expect(embedder.embed).toHaveBeenCalledWith("How do I reset my password?");
  });
});

describe("Search — HyDE path", () => {
  it("embeds the hypothetical answer (not the raw query) and threads tenantId through for attribution", async () => {
    const { search, embedder, queryRewriter, indexQuery } = makeSearch({
      queryRewriter: fakeQueryRewriter("hypothetical text"),
      embedder: fakeEmbedder(HYDE_VECTOR_384),
    });

    const result = await search.execute("How do I reset my password?", FULL_QUERY_CONTEXT);

    expect(queryRewriter.hypotheticalAnswer).toHaveBeenCalledWith(
      "How do I reset my password?",
      FULL_QUERY_CONTEXT.tenantId,
    );
    expect(embedder.embed).toHaveBeenCalledWith("hypothetical text");
    expect(result.plan).toEqual({
      strategy: "hyde",
      hydeFallback: false,
      rerank: { applied: false, fallback: false },
      inference: { outcome: "nothing", widened: false, componentsApplied: false },
    });
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expect(call?.vector).toEqual(HYDE_VECTOR_384);
  });

  it("falls back to raw embedding, in the SAME request, when HyDE fails — and Search still succeeds", async () => {
    const queryRewriter: QueryRewriter = {
      hypotheticalAnswer: vi.fn(async () => {
        throw new Error("llm unavailable");
      }),
    };
    const { search, embedder } = makeSearch({ queryRewriter });

    const result = await search.execute("What is the current roadmap?", FULL_QUERY_CONTEXT);

    expect(embedder.embed).toHaveBeenCalledWith("What is the current roadmap?");
    expect(result.plan).toEqual({
      strategy: "hyde",
      hydeFallback: true,
      rerank: { applied: false, fallback: false },
      inference: { outcome: "nothing", widened: false, componentsApplied: false },
    });
    expect(result.results).toEqual([]); // Search still resolved, just with no candidates
  });

  it("falls back to raw embedding when HyDE returns an empty string", async () => {
    const { search, embedder } = makeSearch({ queryRewriter: fakeQueryRewriter("   ") });

    const result = await search.execute("Summarize the roadmap", FULL_QUERY_CONTEXT);

    expect(embedder.embed).toHaveBeenCalledWith("Summarize the roadmap");
    expect(result.plan.hydeFallback).toBe(true);
  });

  it("falls back to raw embedding when HyDE exceeds its timeout budget", async () => {
    vi.useFakeTimers();
    try {
      const queryRewriter: QueryRewriter = {
        hypotheticalAnswer: vi.fn(() => new Promise<never>(() => {})), // never resolves
      };
      const { search, embedder } = makeSearch({ queryRewriter, hydeTimeoutMs: 10 });

      const resultPromise = search.execute("Summarize the roadmap", FULL_QUERY_CONTEXT);
      await vi.advanceTimersByTimeAsync(15);
      const result = await resultPromise;

      expect(embedder.embed).toHaveBeenCalledWith("Summarize the roadmap");
      expect(result.plan.hydeFallback).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Search — degradation", () => {
  it("Embedder.embed failing -> typed SearchUnavailable, no silent lexical fallback", async () => {
    const embedder: Embedder = {
      embed: vi.fn(async () => {
        throw new Error("model not loaded");
      }),
      dimensions: 384,
      model: "fake",
    };
    const { search } = makeSearch({
      embedder,
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    await expect(search.execute("query", FULL_QUERY_CONTEXT)).rejects.toThrow(
      "search unavailable: embedder.embed failed",
    );
  });

  it("IndexQuery.searchCandidates failing after one retry -> typed SearchUnavailable", async () => {
    const searchCandidates = vi.fn(async () => {
      throw new Error("db down");
    });
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates }) });

    await expect(search.execute("query", FULL_QUERY_CONTEXT)).rejects.toThrow(
      "search unavailable: indexQuery.searchCandidates failed",
    );
    expect(searchCandidates).toHaveBeenCalledTimes(2);
  });

  it("IndexQuery.searchCandidates recovers via the one immediate retry", async () => {
    let call = 0;
    const searchCandidates = vi.fn(async () => {
      call++;
      if (call === 1) throw new Error("transient");
      return [];
    });
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates }) });

    await expect(search.execute("query", FULL_QUERY_CONTEXT)).resolves.toBeDefined();
    expect(searchCandidates).toHaveBeenCalledTimes(2);
  });

  it("relatedEntitiesFor failing with results already in hand -> degrades to omitting relatedEntities, never fails Search", async () => {
    const hit = candidateHit({ ref: { type: "chunk", id: "c1" } });
    const relatedEntitiesFor = vi.fn(async () => {
      throw new Error("graph unavailable");
    });
    const { search } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [hit]), relatedEntitiesFor }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { includeRelated: true });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.relatedEntities).toBeUndefined();
    expect(relatedEntitiesFor).toHaveBeenCalledTimes(2); // one retry, still degrades after
  });

  it("a layer with no candidates yet degrades to an empty result set, never an error", async () => {
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => []) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(result.results).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
  });
});

describe("Search — Relate (include_related batching)", () => {
  it("makes exactly ONE batched relatedEntitiesFor call covering every top hit, never N per-hit calls", async () => {
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "chunk", id: "c3" }, baseScore: 0.7 }),
    ];
    const relatedEntitiesFor = vi.fn(async () => ({
      c1: [{ entity: { id: "e1", name: "Acme", type: "org" }, rel: "mentions" }],
    }));
    const { search, indexQuery } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits), relatedEntitiesFor }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { includeRelated: true, limit: 10 });

    expect(relatedEntitiesFor).toHaveBeenCalledTimes(1);
    expect(vi.mocked(indexQuery.relatedEntitiesFor).mock.calls[0]?.[0].refs).toEqual([
      { type: "chunk", id: "c1" },
      { type: "chunk", id: "c2" },
      { type: "chunk", id: "c3" },
    ]);
    expect(result.results.find((r) => r.ref.id === "c1")?.relatedEntities).toEqual([
      { entity: { id: "e1", name: "Acme", type: "org" }, rel: "mentions" },
    ]);
  });

  it("does not call relatedEntitiesFor at all when include_related is not set", async () => {
    const hit = candidateHit({ ref: { type: "chunk", id: "c1" } });
    const { search, indexQuery } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [hit]) }),
    });

    await search.execute("query", FULL_QUERY_CONTEXT);

    expect(indexQuery.relatedEntitiesFor).not.toHaveBeenCalled();
  });
});

describe("Search — Rank + Assemble", () => {
  it("returns results in RankingPolicy's deterministic total order (final_score desc)", async () => {
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "low" }, baseScore: 0.1 }),
      candidateHit({ ref: { type: "chunk", id: "high" }, baseScore: 0.9 }),
    ];
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(result.results.map((r) => r.ref.id)).toEqual(["high", "low"]);
  });

  it("caps results at `limit` and sets nextCursor iff more candidates remain", async () => {
    const hits = [0.9, 0.8, 0.7].map((score, i) =>
      candidateHit({ ref: { type: "chunk", id: `c${i}` }, baseScore: score }),
    );
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 2 });

    expect(result.results).toHaveLength(2);
    expect(result.nextCursor).toBeDefined();
  });

  it("sets no nextCursor when every candidate fits within `limit`", async () => {
    const hits = [candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 })];
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 10 });

    expect(result.nextCursor).toBeUndefined();
  });

  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4) —
  // proves queryContext.components actually reaches RankingPolicy as
  // callerComponents (search.ts's rankingContext construction), not just that
  // the type accepts it: an otherwise-identical candidate whose components
  // overlap the caller's outranks one that doesn't, with equal baseScore.
  it("threads queryContext.components into ranking — overlap outranks disjoint at equal baseScore", async () => {
    const hits = [
      candidateHit({
        ref: { type: "chunk", id: "disjoint" },
        baseScore: 0.5,
        factContext: { ...BASE_FACT_CONTEXT, components: ["auth"] },
      }),
      candidateHit({
        ref: { type: "chunk", id: "overlap" },
        baseScore: 0.5,
        factContext: { ...BASE_FACT_CONTEXT, components: ["billing"] },
      }),
    ];
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", { ...FULL_QUERY_CONTEXT, components: ["billing"] });

    expect(result.results.map((r) => r.ref.id)).toEqual(["overlap", "disjoint"]);
  });
});

describe("Search — cursor continuation", () => {
  it("skips planning/embedding entirely on a continuation page (same vector, no repeated LLM cost)", async () => {
    const hardFilterContext = toHardFilterContext(FULL_QUERY_CONTEXT);
    const cursor = encodeCursor(VECTOR_384, computeFilterHash(hardFilterContext), {
      score: 10,
      ref: { type: "chunk", id: "already-seen" },
    });
    const hits = [candidateHit({ ref: { type: "chunk", id: "next" }, baseScore: 0.5 })];
    const { search, embedder, queryRewriter, indexQuery } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { cursor });

    expect(embedder.embed).not.toHaveBeenCalled();
    expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
    const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
    expectVectorCloseTo(call?.vector ?? [], VECTOR_384);
    // hydeFallback's initializer (`let hydeFallback = false`) is never
    // reassigned on a cursor-continuation page (resolveVector, which is the
    // only place that reassigns it, is skipped entirely) — it must surface
    // as `false`, not the initializer's mutated value.
    expect(result.plan.hydeFallback).toBe(false);
  });

  it("keyset-continues past the cursor's `after` marker rather than restarting at page 1", async () => {
    const hardFilterContext = toHardFilterContext(FULL_QUERY_CONTEXT);
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "seen-1" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "seen-2" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "chunk", id: "new-1" }, baseScore: 0.7 }),
    ];
    // The marker must carry the actual RankingPolicy final_score, not the
    // raw baseScore — RankingPolicy multiplies by context weights, so this
    // asks the real domain logic what "seen-2" would have scored, exactly as
    // a real minted-on-page-1 cursor would.
    const rankingContext: RankingContext = {
      asOf: FULL_QUERY_CONTEXT.asOf,
      callerScopes: FULL_QUERY_CONTEXT.scopes,
      callerEnvironment: FULL_QUERY_CONTEXT.environment,
      callerRegion: FULL_QUERY_CONTEXT.region,
      isQuestionSeekingQuery: false,
    };
    const seenTwoScore = new RankingPolicy().score(hits[1]!, rankingContext);
    // Cursor's `after` marks the end of a previous page that already returned seen-1/seen-2.
    const cursor = encodeCursor(VECTOR_384, computeFilterHash(hardFilterContext), {
      score: seenTwoScore,
      ref: { type: "chunk", id: "seen-2" },
    });
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { cursor, limit: 10 });

    expect(result.results.map((r) => r.ref.id)).toEqual(["new-1"]);
  });

  it("lets a malformed cursor's InvalidCursorError propagate rather than silently restarting at page 1", async () => {
    const { search } = makeSearch();
    await expect(search.execute("query", FULL_QUERY_CONTEXT, { cursor: "not-a-real-cursor" })).rejects.toThrow();
  });
});

describe("Search — keyset tie-break on equal score", () => {
  // Two hits with the same baseScore and the same factContext score
  // IDENTICALLY under RankingPolicy (score depends only on baseScore +
  // factContext + context, never on ref) — so RankingPolicy.rank's own
  // tie-break (ref ascending) puts "a" before "b", and search.ts's
  // isAfterMarker must independently agree using the SAME ref ordering.
  const rankingContext: RankingContext = {
    asOf: FULL_QUERY_CONTEXT.asOf,
    callerScopes: FULL_QUERY_CONTEXT.scopes,
    callerEnvironment: FULL_QUERY_CONTEXT.environment,
    callerRegion: FULL_QUERY_CONTEXT.region,
    isQuestionSeekingQuery: false,
  };
  const hitA = candidateHit({ ref: { type: "chunk", id: "a" }, baseScore: 5 });
  const hitB = candidateHit({ ref: { type: "chunk", id: "b" }, baseScore: 5 });
  const tiedScore = new RankingPolicy().score(hitA, rankingContext); // identical for hitB too

  it("includes an item whose ref sorts after the marker's ref when their scores tie", async () => {
    const hardFilterContext = toHardFilterContext(FULL_QUERY_CONTEXT);
    const cursor = encodeCursor(VECTOR_384, computeFilterHash(hardFilterContext), {
      score: tiedScore,
      ref: { type: "chunk", id: "a" }, // marker = hitA
    });
    const { search } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [hitA, hitB]) }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { cursor, limit: 10 });

    // "b" ties hitA's score but sorts after it lexicographically -> included.
    expect(result.results.map((r) => r.ref.id)).toEqual(["b"]);
  });

  it("returns no results, without crashing, once the cursor marker is the last item in ranked order", async () => {
    const hardFilterContext = toHardFilterContext(FULL_QUERY_CONTEXT);
    const cursor = encodeCursor(VECTOR_384, computeFilterHash(hardFilterContext), {
      score: tiedScore,
      ref: { type: "chunk", id: "b" }, // marker = hitB, the last item in ["a","b"] ranked order
    });
    const { search } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [hitA, hitB]) }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { cursor, limit: 10 });

    expect(result.results).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
  });

  it("agrees with compareScoredResults's localeCompare ordering on mixed-case refs (code-review finding, fixed 2026-08-13)", async () => {
    // "A" sorts before "a" under plain string comparison but after it under
    // localeCompare — compareScoredResults uses localeCompare, so
    // isAfterMarker must too or pagination silently disagrees with the order
    // RankingPolicy actually sorted these into.
    const hitUpper = candidateHit({ ref: { type: "chunk", id: "A" }, baseScore: 5 });
    const hitLower = candidateHit({ ref: { type: "chunk", id: "a" }, baseScore: 5 });
    const hardFilterContext = toHardFilterContext(FULL_QUERY_CONTEXT);
    const cursor = encodeCursor(VECTOR_384, computeFilterHash(hardFilterContext), {
      score: tiedScore,
      ref: { type: "chunk", id: "a" }, // marker = hitLower, which sorts BEFORE hitUpper under localeCompare
    });
    const { search } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [hitLower, hitUpper]) }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { cursor, limit: 10 });

    expect(result.results.map((r) => r.ref.id)).toEqual(["A"]);
  });
});

describe("Search — nextCursor boundary", () => {
  it("sets no nextCursor when the remaining candidates exactly fill `limit` (neither more nor fewer)", async () => {
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
    ];
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 2 });

    expect(result.results).toHaveLength(2);
    expect(result.nextCursor).toBeUndefined();
  });

  it("sets nextCursor when the overfetched candidate set strictly exceeds `limit` (the exceeds-limit side of the same boundary)", async () => {
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.7 }),
    ];
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 2 });

    expect(result.results).toHaveLength(2);
    expect(result.nextCursor).toBeDefined();
  });
});

describe("Search — Relate ref filtering", () => {
  it("does not call relatedEntitiesFor when includeRelated is set but there are zero results", async () => {
    const { search, indexQuery } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => []) }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { includeRelated: true });

    expect(result.results).toEqual([]);
    expect(indexQuery.relatedEntitiesFor).not.toHaveBeenCalled();
  });

  it("filters non-relatable refs (e.g. summary/community) out of the relatedEntitiesFor batch, keeping chunk and proposition", async () => {
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "proposition", id: "p1" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "summary", id: "s1" }, baseScore: 0.7 }),
    ];
    const relatedEntitiesFor = vi.fn(async () => ({}));
    const { search, indexQuery } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits), relatedEntitiesFor }),
    });

    await search.execute("query", FULL_QUERY_CONTEXT, { includeRelated: true, limit: 10 });

    expect(relatedEntitiesFor).toHaveBeenCalledTimes(1);
    expect(vi.mocked(indexQuery.relatedEntitiesFor).mock.calls[0]?.[0].refs).toEqual([
      { type: "chunk", id: "c1" },
      { type: "proposition", id: "p1" },
    ]);
  });

  it("does not call relatedEntitiesFor at all when every result's ref is non-relatable", async () => {
    const hits = [
      candidateHit({ ref: { type: "summary", id: "s1" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "community", id: "co1" }, baseScore: 0.8 }),
    ];
    const relatedEntitiesFor = vi.fn(async () => ({}));
    const { search, indexQuery } = makeSearch({
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits), relatedEntitiesFor }),
    });

    await search.execute("query", FULL_QUERY_CONTEXT, { includeRelated: true, limit: 10 });

    expect(indexQuery.relatedEntitiesFor).not.toHaveBeenCalled();
  });
});

describe("Search — limit: 0 edge case", () => {
  it("returns an empty page with no nextCursor, without crashing, when limit is 0", async () => {
    const hits = [candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 })];
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 0 });

    expect(result.results).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
  });
});

describe("Search — nextCursor carries the real continuation marker", () => {
  it("encodes the last page item's actual score and ref into nextCursor's `after`, not an empty marker", async () => {
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.7 }),
    ];
    const rankingContext: RankingContext = {
      asOf: FULL_QUERY_CONTEXT.asOf,
      callerScopes: FULL_QUERY_CONTEXT.scopes,
      callerEnvironment: FULL_QUERY_CONTEXT.environment,
      callerRegion: FULL_QUERY_CONTEXT.region,
      isQuestionSeekingQuery: false,
    };
    const expectedScore = new RankingPolicy().score(hits[1]!, rankingContext); // "c1" is the last item of a 2-item page
    const { search } = makeSearch({ indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }) });

    const result = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 2 });

    expect(result.nextCursor).toBeDefined();
    const decoded = decodeCursor(result.nextCursor!);
    expect(decoded.after.score).toBeCloseTo(expectedScore, 10);
    expect(decoded.after.ref).toEqual({ type: "chunk", id: "c1" });
  });
});

// Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md, WP5;
// Assumption A6/A8) — query-context inference in the planning step.
describe("Search — query-context inference (Decision D3)", () => {
  describe("SEARCH_INFER_CONTEXT flag gating (Assumption A6)", () => {
    it("flag off (default): calls hypotheticalAnswer with exactly two args — no widened request, no inference tokens spent", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text");
      const { search } = makeSearch({ queryRewriter }); // inferQueryContext left undefined (default off)

      await search.execute("what were the december rules", NO_CALLER_CONTEXT);

      expect(queryRewriter.hypotheticalAnswer).toHaveBeenCalledWith(
        "what were the december rules",
        NO_CALLER_CONTEXT.tenantId,
      );
    });

    it("flag off (default): result.plan.inference is always {outcome: 'nothing', widened: false}, even on a HyDE path", async () => {
      const { search } = makeSearch({ queryRewriter: fakeQueryRewriter("hypothetical text") });

      const result = await search.execute("what were the december rules", NO_CALLER_CONTEXT);

      expect(result.plan.inference).toEqual({ outcome: "nothing", widened: false, componentsApplied: false });
    });

    it("flag off (default): an inferredContext returned by a non-strict QueryRewriter anyway is still dropped, never widening includePastExpired", async () => {
      // A non-strict model can emit inferredContext even when it wasn't
      // asked to — the flag's rollback guarantee must hold regardless of
      // what the port implementation actually returns.
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true, components: ["billing"] });
      const { search } = makeSearch({ queryRewriter }); // inferQueryContext left undefined (default off)

      const result = await search.execute("what were the december rules", NO_CALLER_CONTEXT);

      expect(result.plan.inference).toEqual({ outcome: "nothing", widened: false, componentsApplied: false });
    });

    it("flag on: calls hypotheticalAnswer with a THIRD arg {infer: true} on a HyDE-eligible query", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true });
      const { search } = makeSearch({ queryRewriter, inferQueryContext: true });

      await search.execute("what were the december rules", NO_CALLER_CONTEXT);

      expect(queryRewriter.hypotheticalAnswer).toHaveBeenCalledWith(
        "what were the december rules",
        NO_CALLER_CONTEXT.tenantId,
        { infer: true },
      );
    });

    it("flag on, raw-path (symbol-like) query: NEVER calls QueryRewriter at all — no inference in v1 for raw-path queries (Assumption A4)", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true });
      const { search } = makeSearch({
        queryRewriter,
        inferQueryContext: true,
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const result = await search.execute("getUserById()", NO_CALLER_CONTEXT);

      expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
      expect(result.plan.inference).toEqual({ outcome: "nothing", widened: false, componentsApplied: false });
    });
  });

  describe("past-only + caller-omitted-only widening (Assumption A8 rules 1-2)", () => {
    it("caller omits include_expired, historical inferred: includePastExpired reaches IndexQuery as true, includeExpired stays false", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true });
      const { search, indexQuery } = makeSearch({ queryRewriter, inferQueryContext: true });

      const result = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includeExpired).toBe(false);
      expect(call?.includePastExpired).toBe(true);
      expect(result.plan.inference).toEqual({ outcome: "inferred", widened: true, componentsApplied: false });
    });

    it("caller passes explicit include_expired: false: the SAME inferred historical marker is WIDEN-ONLY-DISABLED (never overridden)", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true });
      const { search, indexQuery } = makeSearch({ queryRewriter, inferQueryContext: true });
      const explicitFalseContext: QueryContext = { ...NO_CALLER_CONTEXT, includeExpired: false };

      const result = await search.execute("what were the christmas promotion rules", explicitFalseContext);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includeExpired).toBe(false);
      expect(call?.includePastExpired).toBe(false); // disabled — caller expressed a preference
      expect(result.plan.inference.widened).toBe(false);
    });

    it("caller passes explicit include_expired: true: keeps today's full-bypass semantics, distinct from (and unaffected by) the past-only widening", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true });
      const { search, indexQuery } = makeSearch({ queryRewriter, inferQueryContext: true });
      const explicitTrueContext: QueryContext = { ...NO_CALLER_CONTEXT, includeExpired: true };

      const result = await search.execute("what were the christmas promotion rules", explicitTrueContext);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includeExpired).toBe(true); // the caller's own, full-bypass request
      expect(call?.includePastExpired).toBe(false); // inference disabled — a distinct, narrower bound
      expect(result.plan.inference.widened).toBe(false);
    });

    it("no historical inference at all: includePastExpired stays false even though the caller omitted include_expired", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text"); // no inferredContext
      const { search, indexQuery } = makeSearch({ queryRewriter, inferQueryContext: true });

      await search.execute("how does the pricing engine work", NO_CALLER_CONTEXT);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includePastExpired).toBe(false);
    });

    it("a malformed inferredContext.historical (not the literal boolean true) never widens, even defensively at the merge layer", async () => {
      const queryRewriter: QueryRewriter = {
        hypotheticalAnswer: vi.fn(async () => ({
          answer: "hypothetical text",
          inferredContext: { historical: "true" as unknown as true },
        })),
      };
      const { search, indexQuery } = makeSearch({ queryRewriter, inferQueryContext: true });

      await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includePastExpired).toBe(false);
    });
  });

  describe("components merge-precedence (explicit caller value always wins)", () => {
    it("caller supplied no components: inferred components are used for ranking", async () => {
      const hits = [
        candidateHit({
          ref: { type: "chunk", id: "billing-tagged" },
          baseScore: 0.5,
          factContext: { ...BASE_FACT_CONTEXT, components: ["billing"] },
        }),
        candidateHit({
          ref: { type: "chunk", id: "auth-tagged" },
          baseScore: 0.5,
          factContext: { ...BASE_FACT_CONTEXT, components: ["auth"] },
        }),
      ];
      const queryRewriter = fakeQueryRewriter("hypothetical text", { components: ["billing"] });
      const { search } = makeSearch({
        queryRewriter,
        inferQueryContext: true,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
      });

      const result = await search.execute("how does billing work", NO_CALLER_CONTEXT);

      expect(result.results.map((r) => r.ref.id)).toEqual(["billing-tagged", "auth-tagged"]);
      expect(result.plan.inference.outcome).toBe("inferred");
      expect(result.plan.inference.componentsApplied).toBe(true);
    });

    it("caller supplied components: the caller's own value wins, inferred components are ignored entirely", async () => {
      const hits = [
        candidateHit({
          ref: { type: "chunk", id: "billing-tagged" },
          baseScore: 0.5,
          factContext: { ...BASE_FACT_CONTEXT, components: ["billing"] },
        }),
        candidateHit({
          ref: { type: "chunk", id: "auth-tagged" },
          baseScore: 0.5,
          factContext: { ...BASE_FACT_CONTEXT, components: ["auth"] },
        }),
      ];
      const queryRewriter = fakeQueryRewriter("hypothetical text", { components: ["billing"] });
      const { search } = makeSearch({
        queryRewriter,
        inferQueryContext: true,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
      });
      const callerScopedContext: QueryContext = { ...NO_CALLER_CONTEXT, components: ["auth"] };

      const result = await search.execute("how does billing work", callerScopedContext);

      // Caller explicitly wants "auth" — it must outrank "billing" even
      // though the model inferred "billing" from the query text.
      expect(result.results.map((r) => r.ref.id)).toEqual(["auth-tagged", "billing-tagged"]);
      expect(result.plan.inference.componentsApplied).toBe(false);
    });
  });

  describe("inference failure degrades to no-inference (never fails the query)", () => {
    it("the widened call failing produces outcome: 'fallback' (distinct from flag-off's 'nothing') and still resolves via raw-embed fallback", async () => {
      const queryRewriter: QueryRewriter = {
        hypotheticalAnswer: vi.fn(async () => {
          throw new Error("llm unavailable");
        }),
      };
      const { search, embedder } = makeSearch({ queryRewriter, inferQueryContext: true });

      const result = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT);

      expect(embedder.embed).toHaveBeenCalledWith("what were the christmas promotion rules");
      expect(result.plan.hydeFallback).toBe(true);
      expect(result.plan.inference).toEqual({ outcome: "fallback", widened: false, componentsApplied: false });
    });

    it("the widened call timing out also produces outcome: 'fallback'", async () => {
      vi.useFakeTimers();
      try {
        const queryRewriter: QueryRewriter = {
          hypotheticalAnswer: vi.fn(() => new Promise<never>(() => {})), // never resolves
        };
        const { search } = makeSearch({ queryRewriter, inferQueryContext: true, hydeTimeoutMs: 10 });

        const resultPromise = search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT);
        await vi.advanceTimersByTimeAsync(15);
        const result = await resultPromise;

        expect(result.plan.inference).toEqual({ outcome: "fallback", widened: false, componentsApplied: false });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("cursor roundtrip with widening (Assumption A8 rules 3-4)", () => {
    it("mints page 1 with the resolved widening, continues page 2 from the cursor WITHOUT re-inference, and reuses the same includePastExpired", async () => {
      const hits = Array.from({ length: 3 }, (_, i) =>
        candidateHit({ ref: { type: "chunk", id: `c${i}` }, baseScore: 0.9 - i * 0.1 }),
      );
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true });
      const indexQuery = fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) });
      const { search } = makeSearch({ queryRewriter, inferQueryContext: true, indexQuery });

      const page1 = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT, { limit: 2 });
      expect(page1.nextCursor).toBeDefined();
      expect(page1.plan.inference).toEqual({ outcome: "inferred", widened: true, componentsApplied: false });

      vi.mocked(queryRewriter.hypotheticalAnswer).mockClear();
      vi.mocked(indexQuery.searchCandidates).mockClear();

      const page2 = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT, {
        cursor: page1.nextCursor,
        limit: 2,
      });

      expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled(); // no re-inference
      const page2Call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(page2Call?.includePastExpired).toBe(true); // reused, not re-derived
      expect(page2.plan.inference).toEqual({ outcome: "nothing", widened: true, componentsApplied: false }); // no attempt this request, but still effectively widened
    });

    it("mints page 1 with inferred components, continues page 2 ranking with the SAME resolved components instead of falling back to the caller's own (narrower) value", async () => {
      // Regression coverage: page 1 infers components=['billing'], which
      // demotes the non-billing candidate below the page-1 cutoff. If page 2
      // silently fell back to the caller's own (empty) components, the
      // demoted candidate would rescore at neutral weight — possibly above
      // the cursor's `after` marker — and get silently skipped by
      // isAfterMarker instead of correctly continuing the traversal.
      const hits = [
        candidateHit({
          ref: { type: "chunk", id: "billing-1" },
          baseScore: 0.6,
          factContext: { ...BASE_FACT_CONTEXT, components: ["billing"] },
        }),
        candidateHit({
          ref: { type: "chunk", id: "billing-2" },
          baseScore: 0.55,
          factContext: { ...BASE_FACT_CONTEXT, components: ["billing"] },
        }),
        candidateHit({
          ref: { type: "chunk", id: "auth-1" },
          baseScore: 0.5,
          factContext: { ...BASE_FACT_CONTEXT, components: ["auth"] },
        }),
      ];
      const queryRewriter = fakeQueryRewriter("hypothetical text", { components: ["billing"] });
      const indexQuery = fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) });
      const { search } = makeSearch({ queryRewriter, inferQueryContext: true, indexQuery });

      const page1 = await search.execute("how does billing work", NO_CALLER_CONTEXT, { limit: 1 });
      expect(page1.results.map((r) => r.ref.id)).toEqual(["billing-1"]);
      expect(page1.plan.inference.componentsApplied).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      vi.mocked(queryRewriter.hypotheticalAnswer).mockClear();

      const page2 = await search.execute("how does billing work", NO_CALLER_CONTEXT, {
        cursor: page1.nextCursor,
        limit: 2,
      });

      expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled(); // no re-inference
      // Still ranked with components=['billing'] applied, not reset to
      // neutral — billing-2 stays ahead of auth-1.
      expect(page2.results.map((r) => r.ref.id)).toEqual(["billing-2", "auth-1"]);
      expect(page2.plan.inference.componentsApplied).toBe(true);
    });

    it("a pre-deploy-shaped cursor (minted before includePastExpired existed) continues un-widened, never throwing InvalidCursorError", async () => {
      const hardFilterContext = toHardFilterContext(NO_CALLER_CONTEXT);
      // Old 3-arg encodeCursor call shape — no includePastExpired at all.
      const preDeployCursor = encodeCursor(VECTOR_384, computeFilterHash(hardFilterContext), {
        score: 10,
        ref: { type: "chunk", id: "already-seen" },
      });
      const hits = [candidateHit({ ref: { type: "chunk", id: "next" }, baseScore: 0.5 })];
      const { search, indexQuery } = makeSearch({
        inferQueryContext: true,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
      });

      const result = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT, {
        cursor: preDeployCursor,
      });

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includePastExpired).toBe(false);
      expect(result.plan.inference.widened).toBe(false);
    });
  });

  // WP5's literal acceptance scenario (docs/plans/plan-context-intelligence.md
  // WP5 "Acceptance"), combining temporal widening AND components ranking in
  // one query, verbatim.
  describe("acceptance scenario", () => {
    const hits = [
      candidateHit({
        ref: { type: "chunk", id: "billing-tagged" },
        baseScore: 0.5,
        factContext: { ...BASE_FACT_CONTEXT, components: ["billing"] },
      }),
      candidateHit({
        ref: { type: "chunk", id: "auth-tagged" },
        baseScore: 0.5,
        factContext: { ...BASE_FACT_CONTEXT, components: ["auth"] },
      }),
    ];

    it("'what were the christmas promotion rules' with no caller context reaches IndexQuery with past-only widening applied and ranks with inferred components", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true, components: ["billing"] });
      const { search, indexQuery } = makeSearch({
        queryRewriter,
        inferQueryContext: true,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
      });

      const result = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includePastExpired).toBe(true); // past-only widening applied
      expect(result.results.map((r) => r.ref.id)).toEqual(["billing-tagged", "auth-tagged"]); // ranked with inferred components
    });

    it("the same query with explicit include_expired: false gets no temporal widening (A8 rule 2 — 'temporal inference', scoped, never touches components ranking)", async () => {
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true, components: ["billing"] });
      const { search, indexQuery } = makeSearch({
        queryRewriter,
        inferQueryContext: true,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
      });
      const explicitFalseContext: QueryContext = { ...NO_CALLER_CONTEXT, includeExpired: false };

      const result = await search.execute("what were the christmas promotion rules", explicitFalseContext);

      const call = vi.mocked(indexQuery.searchCandidates).mock.calls[0]?.[0];
      expect(call?.includeExpired).toBe(false);
      expect(call?.includePastExpired).toBe(false); // NEITHER widening reaches IndexQuery
      expect(result.plan.inference.widened).toBe(false);
    });

    it("pagination continues from page 1's cursor without re-inference", async () => {
      const threeHits = Array.from({ length: 3 }, (_, i) =>
        candidateHit({ ref: { type: "chunk", id: `c${i}` }, baseScore: 0.9 - i * 0.1 }),
      );
      const queryRewriter = fakeQueryRewriter("hypothetical text", { historical: true, components: ["billing"] });
      const indexQuery = fakeIndexQuery({ searchCandidates: vi.fn(async () => threeHits) });
      const { search } = makeSearch({ queryRewriter, inferQueryContext: true, indexQuery });

      const page1 = await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT, { limit: 2 });
      vi.mocked(queryRewriter.hypotheticalAnswer).mockClear();

      await search.execute("what were the christmas promotion rules", NO_CALLER_CONTEXT, {
        cursor: page1.nextCursor,
        limit: 2,
      });

      expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
    });
  });
});

// docs/plans/plan-cross-encoder-reranking.md Phase 3 — stage 4.5 (Rerank),
// between stage 4 (Rank) and keyset-continuation slicing. All hits share the
// SAME factContext, so RankingPolicy applies an identical common multiplier
// to each — pre-rerank order is purely baseScore-descending (c0 > c1 > c2),
// which keeps every test's expected order easy to reason about regardless
// of the exact numeric ranking weights.
describe("Search — Rerank (stage 4.5)", () => {
  const rerankHits = [
    candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
    candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
    candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.7 }),
  ];

  it("makes no port call at all when disabled, and records onRerankOutcome('disabled')", async () => {
    const onRerankOutcome = vi.fn();
    const { search, reranker } = makeSearch({
      onRerankOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(reranker.scorePairs).not.toHaveBeenCalled();
    expect(onRerankOutcome).toHaveBeenCalledWith("disabled");
    expect(result.plan.rerank).toEqual({ applied: false, fallback: false });
  });

  it("applies reranked scores, correctly reordering across the window boundary, and records onRerankOutcome('applied')", async () => {
    const onRerankOutcome = vi.fn();
    // Window = top 2 (c0, c1). c0 is crushed by an extremely negative raw
    // score; c1 stays near-neutral-high. c2, just outside the window, is
    // untouched — the corrected full-re-sort design must place it above
    // the demoted c0 in the final order.
    const reranker = fakeReranker({ scorePairs: vi.fn(async () => [-1000, 5]) });
    const { search } = makeSearch({
      rerankEnabled: true,
      rerankTopN: 2,
      reranker,
      onRerankOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(result.results.map((r) => r.ref.id)).toEqual(["c1", "c2", "c0"]);
    expect(result.plan.rerank).toEqual({ applied: true, fallback: false });
    expect(onRerankOutcome).toHaveBeenCalledWith("applied");
  });

  it("falls back to unmodified ranked when scorePairs throws, calling it exactly once (never retried — it's a deterministic local call, not an idempotent remote read)", async () => {
    const onRerankOutcome = vi.fn();
    const scorePairs = vi.fn(async () => {
      throw new Error("model crashed");
    });
    const reranker = fakeReranker({ scorePairs });
    const { search } = makeSearch({
      rerankEnabled: true,
      reranker,
      onRerankOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(result.results.map((r) => r.ref.id)).toEqual(["c0", "c1", "c2"]); // unmodified ranked order
    expect(result.plan.rerank).toEqual({ applied: false, fallback: true });
    expect(onRerankOutcome).toHaveBeenCalledWith("fallback");
    expect(scorePairs).toHaveBeenCalledTimes(1);
  });

  it("falls back to unmodified ranked when scorePairs exceeds its timeout budget, and records onRerankOutcome('fallback')", async () => {
    vi.useFakeTimers();
    try {
      const onRerankOutcome = vi.fn();
      const reranker = fakeReranker({ scorePairs: vi.fn(() => new Promise<number[]>(() => {})) }); // never resolves
      const { search } = makeSearch({
        rerankEnabled: true,
        rerankTimeoutMs: 10,
        reranker,
        onRerankOutcome,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const resultPromise = search.execute("query", FULL_QUERY_CONTEXT);
      await vi.advanceTimersByTimeAsync(15);
      const result = await resultPromise;

      expect(result.results.map((r) => r.ref.id)).toEqual(["c0", "c1", "c2"]);
      expect(result.plan.rerank).toEqual({ applied: false, fallback: true });
      expect(onRerankOutcome).toHaveBeenCalledWith("fallback");
    } finally {
      vi.useRealTimers();
    }
  });

  // Code-review finding, fixed 2026-08-13: a caller giving up on `withTimeout`'s
  // race does not by itself stop the real reranker call — the reranker port's
  // optional AbortSignal is how an aborter-aware adapter (e.g. XenovaReranker)
  // can actually notice and bound how long it keeps running. This only proves
  // Search does its half (passing a signal and aborting it on timeout) — the
  // adapter's own abort handling is covered by reranking's own test suite.
  it("aborts the signal passed to scorePairs once the timeout budget is exceeded", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const reranker = fakeReranker({
        scorePairs: vi.fn((_query: string, _candidates: string[], signal?: AbortSignal) => {
          capturedSignal = signal;
          return new Promise<number[]>(() => {}); // never resolves on its own
        }),
      });
      const { search } = makeSearch({
        rerankEnabled: true,
        rerankTimeoutMs: 10,
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const resultPromise = search.execute("query", FULL_QUERY_CONTEXT);
      await vi.advanceTimersByTimeAsync(0); // let pending microtasks reach the scorePairs call
      expect(capturedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(15);
      await resultPromise;

      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to unmodified ranked when scorePairs returns a mismatched rawScores length, and records onRerankOutcome('fallback')", async () => {
    const onRerankOutcome = vi.fn();
    // Window is 2 (rerankTopN below), but scorePairs returns 3 raw scores.
    const reranker = fakeReranker({ scorePairs: vi.fn(async () => [1, 2, 3]) });
    const { search } = makeSearch({
      rerankEnabled: true,
      rerankTopN: 2,
      reranker,
      onRerankOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(result.results.map((r) => r.ref.id)).toEqual(["c0", "c1", "c2"]);
    expect(result.plan.rerank).toEqual({ applied: false, fallback: true });
    expect(onRerankOutcome).toHaveBeenCalledWith("fallback");
  });

  // Bounded concurrency is no longer Search's own concern (moved to
  // `@knowhow/reranking`'s `BoundedConcurrencyReranker`, exercised by that
  // package's own bounded-concurrency-reranker.test.ts) — Search only needs
  // to prove it treats the resulting `RerankerCapacityExceededError` the
  // same as any other rerank failure: fall back, never special-case it.
  it("degrades to unmodified ranked when the reranker port throws RerankerCapacityExceededError, same as any other rerank failure", async () => {
    vi.useFakeTimers();
    try {
      const onRerankOutcome = vi.fn();
      const scorePairs = vi.fn(async () => {
        throw new RerankerCapacityExceededError(4);
      });
      const reranker = fakeReranker({ scorePairs });
      const { search } = makeSearch({
        rerankEnabled: true,
        reranker,
        onRerankOutcome,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const resultPromise = search.execute("query", FULL_QUERY_CONTEXT);
      await vi.advanceTimersByTimeAsync(RERANK_CAPACITY_RETRY_DELAY_MS + 1);
      const result = await resultPromise;

      expect(result.results.map((r) => r.ref.id)).toEqual(["c0", "c1", "c2"]); // unmodified ranked order
      expect(result.plan.rerank).toEqual({ applied: false, fallback: true });
      expect(onRerankOutcome).toHaveBeenCalledWith("fallback");
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes exactly ONE scorePairs call regardless of rerankTopN size (never N per-candidate calls)", async () => {
    const scorePairs = vi.fn(async (_query: string, candidates: string[]) => candidates.map(() => 1));
    const reranker = fakeReranker({ scorePairs });
    const { search } = makeSearch({
      rerankEnabled: true,
      rerankTopN: 50, // far more than rerankHits.length (3)
      reranker,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    await search.execute("query", FULL_QUERY_CONTEXT);

    expect(scorePairs).toHaveBeenCalledTimes(1);
  });

  it("reruns rerank identically on a cursor-continuation page (determinism regression)", async () => {
    const scorePairs = vi.fn(async () => [-1000, 5, 5]); // same deterministic scores every call
    const reranker = fakeReranker({ scorePairs });
    const { search } = makeSearch({
      rerankEnabled: true,
      rerankTopN: 3,
      reranker,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    const page1 = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
    expect(page1.nextCursor).toBeDefined();

    const page2 = await search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 });

    // Stage 4.5 recomputes on every page, not just page 1 — same
    // deterministic rawScores both times, so page2's item is the NEXT
    // entry in the SAME reranked total order as page1, not a re-shuffled
    // order or a repeat of page1's item.
    expect(scorePairs).toHaveBeenCalledTimes(2);
    expect(page1.results.map((r) => r.ref.id)).toEqual(["c1"]);
    expect(page2.results.map((r) => r.ref.id)).toEqual(["c2"]);
    expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });
    expect(page2.plan.rerank).toEqual({ applied: true, fallback: false });
  });

  it("rejects a continuation page whose query text differs from the cursor's mint-time query, rather than silently re-scoring candidates against the new query and corrupting keyset pagination", async () => {
    // A real cross-encoder's scores depend on the query string — this fake
    // reranker mimics that by returning different scores for a different
    // query, exactly the "rephrased follow-up call" scenario that used to
    // desync `isAfterMarker`'s keyset walk with no error at all.
    const scorePairs = vi.fn(async (query: string) =>
      query === "original wording" ? [-1000, 5, 5] : [-1000, 20, 5],
    );
    const reranker = fakeReranker({ scorePairs });
    const { search } = makeSearch({
      rerankEnabled: true,
      rerankTopN: 3,
      reranker,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    const page1 = await search.execute("original wording", FULL_QUERY_CONTEXT, { limit: 1 });
    expect(page1.nextCursor).toBeDefined();

    await expect(
      search.execute("original wording, rephrased", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 }),
    ).rejects.toThrow(InvalidCursorError);
  });

  describe("cursor rerank-outcome consistency (score-scale mismatch guard)", () => {
    it("rejects a continuation page whose rerank outcome (fallback) differs from the marker's mint-time outcome (applied) rather than silently comparing scores from different scales", async () => {
      const workingReranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
      const { search: page1Search } = makeSearch({
        rerankEnabled: true,
        reranker: workingReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });
      const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });
      expect(page1.nextCursor).toBeDefined();

      const brokenReranker = fakeReranker({
        scorePairs: vi.fn(async () => {
          throw new Error("model crashed");
        }),
      });
      const { search: page2Search } = makeSearch({
        rerankEnabled: true,
        reranker: brokenReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      await expect(
        page2Search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 }),
      ).rejects.toThrow(InvalidCursorError);
    });

    it("continues normally across pages that stay on the SAME (unblended) scale, page 1 a real fallback and page 2 a forced skip", async () => {
      const brokenReranker = fakeReranker({
        scorePairs: vi.fn(async () => {
          throw new Error("model crashed");
        }),
      });
      const { search } = makeSearch({
        rerankEnabled: true,
        reranker: brokenReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const page1 = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.plan.rerank).toEqual({ applied: false, fallback: true });

      const page2 = await search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 });

      // Page 2's cursor was minted with rerankApplied: false -> forceSkip,
      // NOT a second real fallback: only ONE scorePairs call total (page 1's),
      // and page 2's wire shape is fallback: false (code-review finding,
      // fixed 2026-08-13) — no degradation occurred on page 2.
      expect(brokenReranker.scorePairs).toHaveBeenCalledTimes(1);
      expect(page2.plan.rerank).toEqual({ applied: false, fallback: false });
      expect(page2.results.map((r) => r.ref.id)).toEqual(["c1"]);
    });

    // Plan-audit finding, fixed 2026-08-13: previously ANY divergence from
    // the cursor's mint-time outcome threw InvalidCursorError, even in this
    // direction — where the cursor says "unblended scale" and this page's
    // reranker would actually succeed. Forcing this page to skip the port
    // call entirely (rather than attempting it and then discovering the
    // mismatch) makes this direction never fail, deterministically.
    it("skips the port call and stays on the cursor's unblended scale when this page's reranker would otherwise succeed", async () => {
      const brokenReranker = fakeReranker({
        scorePairs: vi.fn(async () => {
          throw new Error("model crashed");
        }),
      });
      const { search: page1Search } = makeSearch({
        rerankEnabled: true,
        reranker: brokenReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });
      const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.plan.rerank).toEqual({ applied: false, fallback: true });
      expect(page1.nextCursor).toBeDefined();

      const workingReranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
      const { search: page2Search } = makeSearch({
        rerankEnabled: true,
        reranker: workingReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const page2 = await page2Search.execute("query", FULL_QUERY_CONTEXT, {
        cursor: page1.nextCursor,
        limit: 1,
      });

      expect(workingReranker.scorePairs).not.toHaveBeenCalled();
      // Forced skip, not a degradation (code-review finding, fixed
      // 2026-08-13): fallback: false distinguishes this from page1's real
      // fallback above.
      expect(page2.plan.rerank).toEqual({ applied: false, fallback: false });
      expect(page2.results.map((r) => r.ref.id)).toEqual(["c1"]); // unmodified ranked order, same as page1's scale
    });

    // Code-review finding, fixed 2026-08-13: SEARCH_RERANK_ENABLED is
    // documented (spec-search.md) as a "single env var flip, zero risk"
    // rollback — but disabling it mid-session used to unconditionally
    // short-circuit to "disabled" on every page, hard-rejecting any cursor
    // minted while reranking was applied via InvalidCursorError. A
    // continuation page must still attempt reranking when the cursor
    // requires it, so an in-flight paginated session survives the flag flip.
    it("still attempts (and can apply) reranking on a continuation page whose cursor requires it, even though rerankEnabled has since been flipped off", async () => {
      const workingReranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
      const { search: page1Search } = makeSearch({
        rerankEnabled: true,
        reranker: workingReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });
      const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });
      expect(page1.nextCursor).toBeDefined();

      // Same reranker, but this page's Search instance has the flag off —
      // simulating an operator flipping SEARCH_RERANK_ENABLED=false between
      // the two requests.
      const { search: page2Search } = makeSearch({
        rerankEnabled: false,
        reranker: workingReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const page2 = await page2Search.execute("query", FULL_QUERY_CONTEXT, {
        cursor: page1.nextCursor,
        limit: 1,
      });

      expect(workingReranker.scorePairs).toHaveBeenCalledTimes(2); // page1 + page2, despite page2's flag being off
      expect(page2.plan.rerank).toEqual({ applied: true, fallback: false });
      expect(page2.results.map((r) => r.ref.id)).toEqual(["c1"]); // uniform raw scores -> order unchanged; page2 continues after page1's c0
    });

    it("still respects the disabled flag for a brand-new (page-1) request, never calling the port", async () => {
      const reranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
      const { search } = makeSearch({
        rerankEnabled: false,
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
      });

      const result = await search.execute("query", FULL_QUERY_CONTEXT);

      expect(reranker.scorePairs).not.toHaveBeenCalled();
      expect(result.plan.rerank).toEqual({ applied: false, fallback: false });
    });

    it("falls back (and still rejects the cursor) when a mid-session-disabled page's forced attempt itself fails", async () => {
      const workingReranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
      const { search: page1Search } = makeSearch({
        rerankEnabled: true,
        reranker: workingReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });
      const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.nextCursor).toBeDefined();

      const brokenReranker = fakeReranker({
        scorePairs: vi.fn(async () => {
          throw new Error("model crashed");
        }),
      });
      const { search: page2Search } = makeSearch({
        rerankEnabled: false,
        reranker: brokenReranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      await expect(
        page2Search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 }),
      ).rejects.toThrow(InvalidCursorError);
      expect(brokenReranker.scorePairs).toHaveBeenCalledTimes(1); // still attempted, just failed
    });

    // Code-review finding, fixed 2026-08-13: `rerankApplied` alone pins the
    // scale FAMILY (blended vs plain) but not WHICH blended scale — a
    // `SEARCH_RERANK_TOP_N` config change or rolling deploy between mint and
    // continuation could otherwise silently misalign pagination even though
    // both pages report "applied".
    it("rejects a continuation page whose rerankTopN differs from the cursor's mint-time window, even though both pages applied reranking", async () => {
      const reranker = fakeReranker({ scorePairs: vi.fn(async (_query: string, candidates: string[]) => candidates.map(() => 5)) });
      const { search: page1Search } = makeSearch({
        rerankEnabled: true,
        rerankTopN: 2,
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });
      const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });
      expect(page1.nextCursor).toBeDefined();

      const { search: page2Search } = makeSearch({
        rerankEnabled: true,
        rerankTopN: 3, // window size drifted between mint and continuation
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      await expect(
        page2Search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 }),
      ).rejects.toThrow(InvalidCursorError);
    });

    // Code-review finding, fixed 2026-08-13: `assertRerankWindowConsistent`
    // must compare the WINDOW ACTUALLY BLENDED (`min(configured rerankTopN,
    // candidate pool size)`), not the raw configured `rerankTopN` value.
    // Here the config is IDENTICAL on both pages, but the candidate pool
    // shrinks from 2 to 3 items between mint and continuation (e.g. more
    // content indexed in between) — the actual window still drifts (2 vs 3)
    // even though comparing the raw config values alone would see no
    // difference and wrongly let this page through.
    it("rejects a continuation page whose actual rerank window differs due to candidate-pool-size drift, even though the configured rerankTopN is unchanged", async () => {
      const smallPool = [
        candidateHit({ ref: { type: "chunk", id: "s0" }, baseScore: 0.9 }),
        candidateHit({ ref: { type: "chunk", id: "s1" }, baseScore: 0.8 }),
      ];
      const reranker = fakeReranker({
        scorePairs: vi.fn(async (_query: string, candidates: string[]) => candidates.map(() => 5)),
      });
      const { search: page1Search } = makeSearch({
        rerankEnabled: true,
        rerankTopN: 5, // larger than either pool below, so the window is always pool-size-bound
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => smallPool) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });
      const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });
      expect(page1.nextCursor).toBeDefined();

      const { search: page2Search } = makeSearch({
        rerankEnabled: true,
        rerankTopN: 5, // unchanged config
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }), // 3 items, not 2
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      await expect(
        page2Search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 }),
      ).rejects.toThrow(InvalidCursorError);
    });

    it("continues normally when rerankTopN stays the same across pages", async () => {
      const reranker = fakeReranker({ scorePairs: vi.fn(async (_query: string, candidates: string[]) => candidates.map(() => 5)) });
      const { search } = makeSearch({
        rerankEnabled: true,
        rerankTopN: 2,
        reranker,
        indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
        queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
      });

      const page1 = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
      expect(page1.nextCursor).toBeDefined();

      const page2 = await search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 });

      expect(page2.plan.rerank).toEqual({ applied: true, fallback: false });
    });

    describe("capacity-exceeded retry (transient concurrency-cap contention)", () => {
      it("retries once after a short delay and applies reranking when the retry succeeds, matching the cursor's mint-time 'applied' outcome", async () => {
        vi.useFakeTimers();
        try {
          const workingReranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
          const { search: page1Search } = makeSearch({
            rerankEnabled: true,
            reranker: workingReranker,
            indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
            queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
          });
          const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
          expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });

          const scorePairs = vi
            .fn()
            .mockRejectedValueOnce(new RerankerCapacityExceededError(4))
            .mockResolvedValueOnce([5, 5, 5]);
          const { search: page2Search } = makeSearch({
            rerankEnabled: true,
            reranker: fakeReranker({ scorePairs }),
            indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
            queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
          });

          const page2Promise = page2Search.execute("query", FULL_QUERY_CONTEXT, {
            cursor: page1.nextCursor,
            limit: 1,
          });
          await vi.advanceTimersByTimeAsync(RERANK_CAPACITY_RETRY_DELAY_MS + 1);
          const page2 = await page2Promise;

          expect(scorePairs).toHaveBeenCalledTimes(2);
          expect(page2.plan.rerank).toEqual({ applied: true, fallback: false });
        } finally {
          vi.useRealTimers();
        }
      });

      it("falls back (and still rejects a mismatched cursor) when the retry ALSO throws capacity-exceeded — bounded to exactly one retry", async () => {
        vi.useFakeTimers();
        try {
          const workingReranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5, 5]) });
          const { search: page1Search } = makeSearch({
            rerankEnabled: true,
            reranker: workingReranker,
            indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
            queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
          });
          const page1 = await page1Search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
          expect(page1.plan.rerank).toEqual({ applied: true, fallback: false });

          const scorePairs = vi.fn().mockRejectedValue(new RerankerCapacityExceededError(4));
          const { search: page2Search } = makeSearch({
            rerankEnabled: true,
            reranker: fakeReranker({ scorePairs }),
            indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
            queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
          });

          const page2Promise = page2Search.execute("query", FULL_QUERY_CONTEXT, {
            cursor: page1.nextCursor,
            limit: 1,
          });
          const assertion = expect(page2Promise).rejects.toThrow(InvalidCursorError);
          await vi.advanceTimersByTimeAsync(RERANK_CAPACITY_RETRY_DELAY_MS + 1);
          await assertion;

          expect(scorePairs).toHaveBeenCalledTimes(2); // exactly one retry, never more
        } finally {
          vi.useRealTimers();
        }
      });

      it("does not retry a non-capacity failure (e.g. a model crash), calling scorePairs exactly once", async () => {
        const scorePairs = vi.fn().mockRejectedValue(new Error("model crashed"));
        const { search } = makeSearch({
          rerankEnabled: true,
          reranker: fakeReranker({ scorePairs }),
          indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => rerankHits) }),
          queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
        });

        const result = await search.execute("query", FULL_QUERY_CONTEXT);

        expect(scorePairs).toHaveBeenCalledTimes(1);
        expect(result.plan.rerank).toEqual({ applied: false, fallback: true });
      });
    });
  });
});

// docs/plans/plan-workstream-2.md Phase 5 — SearchDeps.onQueryOutcome, the
// whole-execute outcome callback (the same optional-callback convention
// onRerankOutcome established for stage 4.5 above). Fires exactly once per
// execute, at return time, carrying the raw facts a composition root needs
// for search_query_duration_ms / search_query_outcome_total and the
// coverage-signal log — search/ itself stays policy-free about classification
// (ok/zero_results/low_score is main.ts's job, never this module's).
describe("Search — adaptive routing (plan-workstream-6.md Phase 3)", () => {
  const lookup = () => new QueryPlanner(fixedClassifier({ route: "lookup" }));
  const hits = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      candidateHit({ ref: { type: "chunk", id: `c${String(i).padStart(3, "0")}` }, baseScore: 0.9 - i * 0.001 }),
    );
  const withHits = (n: number) => fakeIndexQuery({ searchCandidates: vi.fn(async () => hits(n)) });
  const limitOf = (iq: IndexQuery, call = 0) => vi.mocked(iq.searchCandidates).mock.calls[call]?.[0]?.limit;

  it("flag off: a lookup-route query still calls the rewriter and uses the standard pool", async () => {
    const { search, queryRewriter, indexQuery } = makeSearch({ queryPlanner: lookup() });
    await search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(queryRewriter.hypotheticalAnswer).toHaveBeenCalledTimes(1);
    expect(limitOf(indexQuery)).toBe(50);
  });

  it("flag on + lookup: no rewriter call, raw strategy, no fallback, reduced pool, forgone inference", async () => {
    const { search, queryRewriter, embedder, indexQuery } = makeSearch({
      queryPlanner: lookup(),
      adaptiveRouting: true,
      inferQueryContext: true,
    });
    const result = await search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
    expect(embedder.embed).toHaveBeenCalledWith("q");
    expect(result.plan.strategy).toBe("raw");
    expect(result.plan.hydeFallback).toBe(false);
    expect(result.plan.inference.outcome).toBe("nothing");
    expect(limitOf(indexQuery)).toBe(20);
  });

  it("flag on + standard/complex: identical rewriter and searchCandidates arguments to flag off", async () => {
    for (const route of ["standard", "complex"] as const) {
      const off = makeSearch({ queryPlanner: new QueryPlanner(fixedClassifier({ route })) });
      const on = makeSearch({ queryPlanner: new QueryPlanner(fixedClassifier({ route })), adaptiveRouting: true });
      await off.search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
      await on.search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
      expect(vi.mocked(on.indexQuery.searchCandidates).mock.calls[0]).toEqual(
        vi.mocked(off.indexQuery.searchCandidates).mock.calls[0],
      );
      expect(on.queryRewriter.hypotheticalAnswer).toHaveBeenCalledTimes(1);
    }
  });

  it("symbol-like queries are unchanged (never lookup)", async () => {
    const { search, indexQuery } = makeSearch({
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true, route: "standard" })),
      adaptiveRouting: true,
    });
    await search.execute("foo_bar", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(limitOf(indexQuery)).toBe(50);
  });

  it("lookup pool is never larger than the standard pool for any configured tuple", async () => {
    const tuples = [
      { overfetchFactor: 1, overfetchFloor: 10, overfetchCap: 30 },
      { overfetchFactor: 8, overfetchFloor: 100 },
      {},
    ];
    for (const limit of [1, 5, 10, 15, 25, 100]) {
      for (const tuple of tuples) {
        const a = makeSearch({ queryPlanner: lookup(), adaptiveRouting: true, ...tuple });
        const b = makeSearch({ queryPlanner: lookup(), ...tuple });
        await a.search.execute("q", FULL_QUERY_CONTEXT, { limit });
        await b.search.execute("q", FULL_QUERY_CONTEXT, { limit });
        expect(limitOf(a.indexQuery)).toBeLessThanOrEqual(limitOf(b.indexQuery)!);
      }
    }
  });

  it("limit 25 (above the floor) gets 2 x limit", async () => {
    const { search, indexQuery } = makeSearch({ queryPlanner: lookup(), adaptiveRouting: true });
    await search.execute("q", FULL_QUERY_CONTEXT, { limit: 25 });
    expect(limitOf(indexQuery)).toBe(50);
  });

  it("paginates the 20-candidate pool: page 2 returns the rest, page 3 would be empty", async () => {
    const { search } = makeSearch({
      queryPlanner: lookup(),
      adaptiveRouting: true,
      indexQuery: withHits(20),
    });
    const p1 = await search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(p1.results).toHaveLength(10);
    expect(p1.nextCursor).toBeDefined();
    const p2 = await search.execute("q", FULL_QUERY_CONTEXT, { limit: 10, cursor: p1.nextCursor });
    expect(p2.results).toHaveLength(10);
    expect(p2.nextCursor).toBeUndefined();
  });

  it("mints rerankTopN equal to the lookup pool actually windowed (20, not 30/50) and page 2 matches", async () => {
    const reranker = fakeReranker({ scorePairs: vi.fn(async (_q: string, texts: string[]) => texts.map(() => 0.5)) });
    const deps = { queryPlanner: lookup(), adaptiveRouting: true, rerankEnabled: true, reranker, rerankTopN: 30 };
    const { search } = makeSearch({ ...deps, indexQuery: withHits(20) });
    const p1 = await search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(decodeCursor(p1.nextCursor!).rerankTopN).toBe(20);
    const p2 = await search.execute("q", FULL_QUERY_CONTEXT, { limit: 10, cursor: p1.nextCursor });
    expect(p2.results).toHaveLength(10);
  });

  it("route is cursor-carried: minted routing on, served by a fresh Search with routing off, keeps the 20-pool", async () => {
    const on = makeSearch({ queryPlanner: lookup(), adaptiveRouting: true, indexQuery: withHits(20) });
    const p1 = await on.search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(decodeCursor(p1.nextCursor!).route).toBe("lookup");

    const off = makeSearch({ queryPlanner: lookup(), indexQuery: withHits(20) });
    const p2 = await off.search.execute("q", FULL_QUERY_CONTEXT, { limit: 10, cursor: p1.nextCursor });
    expect(limitOf(off.indexQuery)).toBe(20);
    expect(p2.results).toHaveLength(10);
    expect(off.queryRewriter.hypotheticalAnswer).not.toHaveBeenCalled();
  });

  // Bounded-damage claim: the rerank window rides in the cursor too, so even if
  // the route were NOT carried, the drifted pool (50 vs 20) would change the
  // window (min(30, 50) vs 20) and be rejected instead of silently re-scoring.
  it("rerank_window guard: a 20-window cursor served without the lookup route (window 30) is rejected", async () => {
    const reranker = fakeReranker({ scorePairs: vi.fn(async (_q: string, texts: string[]) => texts.map(() => 0.5)) });
    const base = { queryPlanner: lookup(), rerankEnabled: true, reranker, indexQuery: withHits(50) };
    // Routing off + rerankTopN 20: same cursor shape as a lookup cursor whose route was lost.
    const minted = await makeSearch({ ...base, rerankTopN: 20 }).search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    const decoded = decodeCursor(minted.nextCursor!);
    expect(decoded.route).toBeUndefined();
    expect(decoded.rerankTopN).toBe(20);

    const served = makeSearch({ ...base, rerankTopN: 30 }).search;
    const error = await served
      .execute("q", FULL_QUERY_CONTEXT, { limit: 10, cursor: minted.nextCursor })
      .then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidCursorError);
    expect((error as InvalidCursorError).message).toContain("rerank window mismatch");
  });

  it("minted routing off, served routing on: keeps the standard 50-pool", async () => {
    const off = makeSearch({ queryPlanner: lookup(), indexQuery: withHits(30) });
    const p1 = await off.search.execute("q", FULL_QUERY_CONTEXT, { limit: 10 });
    expect(decodeCursor(p1.nextCursor!).route).toBeUndefined();
    const on = makeSearch({ queryPlanner: lookup(), adaptiveRouting: true, indexQuery: withHits(30) });
    await on.search.execute("q", FULL_QUERY_CONTEXT, { limit: 10, cursor: p1.nextCursor });
    expect(limitOf(on.indexQuery)).toBe(50);
  });

  it("onQueryOutcome.route is 'off' with routing off and the real route when on", async () => {
    const offCb = vi.fn();
    const onCb = vi.fn();
    await makeSearch({ queryPlanner: lookup(), onQueryOutcome: offCb }).search.execute("q", FULL_QUERY_CONTEXT);
    await makeSearch({ queryPlanner: lookup(), adaptiveRouting: true, onQueryOutcome: onCb }).search.execute(
      "q",
      FULL_QUERY_CONTEXT,
    );
    expect(offCb.mock.calls[0]?.[0].route).toBe("off");
    expect(onCb.mock.calls[0]?.[0].route).toBe("lookup");
  });
});

describe("Search — onQueryOutcome (query-outcome callback)", () => {
  const rankingContext: RankingContext = {
    asOf: FULL_QUERY_CONTEXT.asOf,
    callerScopes: FULL_QUERY_CONTEXT.scopes,
    callerEnvironment: FULL_QUERY_CONTEXT.environment,
    callerRegion: FULL_QUERY_CONTEXT.region,
    isQuestionSeekingQuery: false,
  };

  it("fires exactly once per execute, at return time, with every field faithful to this request", async () => {
    const onQueryOutcome = vi.fn();
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
    ];
    const { search } = makeSearch({
      onQueryOutcome,
      queryRewriter: fakeQueryRewriter("hypothetical text", { historical: true }),
      inferQueryContext: true,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
    });

    const result = await search.execute("what were the christmas rules", FULL_QUERY_CONTEXT);

    expect(onQueryOutcome).toHaveBeenCalledTimes(1);
    // The full shape is asserted whole (not field-by-field on separate
    // expect()s) so an accidentally added/renamed field fails loudly here —
    // main.ts's classification and the coverage log consume this exact shape.
    expect(onQueryOutcome).toHaveBeenCalledWith({
      query: "what were the christmas rules",
      tenantId: FULL_QUERY_CONTEXT.tenantId,
      isFirstPage: true,
      resultCount: 2,
      // The real RankingPolicy final score of the page's top hit (same
      // derivation the cursor tests use), not the raw baseScore.
      topScore: new RankingPolicy().score(hits[0]!, rankingContext),
      durationMs: expect.any(Number),
      hydeFallback: false,
      inferenceOutcome: "inferred",
      rerankOutcome: "disabled", // rerankEnabled unset — no port call
      resultCountBySourceType: { chunk: 2 },
      route: "off", // adaptiveRouting unset
      queryArms: 1, // multi-query unset: the primary arm only
      requestedArms: 1,
      classifiedRoute: expect.stringMatching(/^(lookup|standard|complex)$/),
      droppedEmbedArms: 0,
      droppedRetrievalArms: 0,
    });
    expect(result.results).toHaveLength(2); // emission happened AFTER assembly, not instead of it
  });

  it("isFirstPage is false for a cursor-continuation page (pagination ending, not a coverage gap), and topScore is that page's own top score", async () => {
    const onQueryOutcome = vi.fn();
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.7 }),
    ];
    const { search } = makeSearch({
      onQueryOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
    });

    const page1 = await search.execute("query", FULL_QUERY_CONTEXT, { limit: 1 });
    const page2 = await search.execute("query", FULL_QUERY_CONTEXT, { cursor: page1.nextCursor, limit: 1 });

    expect(onQueryOutcome).toHaveBeenCalledTimes(2); // once per execute, never more
    const first = onQueryOutcome.mock.calls[0]?.[0];
    const second = onQueryOutcome.mock.calls[1]?.[0];
    expect(first?.isFirstPage).toBe(true);
    expect(second?.isFirstPage).toBe(false);
    // Page 2's topScore is the top of the RETURNED page (c1, the next item
    // after page 1's marker), not the candidate pool's top (c0) — a pool-top
    // reading would misclassify a healthy continuation page as low-score.
    expect(second?.resultCount).toBe(1);
    expect(second?.topScore).toBe(new RankingPolicy().score(hits[1]!, rankingContext));
    // Page 2's raw RerankOutcome is "disabled", not "skipped": with
    // rerankEnabled unset, `rerank`'s disabled short-circuit fires before its
    // forceSkip branch ever runs (the flag-off posture means no port call was
    // even contemplated, so there is nothing to have skipped). "skipped"
    // requires the flag ON with a cursor minted un-blended — the raw
    // four-value split threading, not the two-boolean wire projection that
    // can't distinguish either case from the other.
    expect(second?.rerankOutcome).toBe("disabled");
  });

  it("resultCount/topScore are faithful for a limit-truncated page (the returned page, not the candidate pool)", async () => {
    const onQueryOutcome = vi.fn();
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.7 }),
    ];
    const { search } = makeSearch({
      onQueryOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
    });

    await search.execute("query", FULL_QUERY_CONTEXT, { limit: 2 });

    expect(onQueryOutcome).toHaveBeenCalledTimes(1);
    const outcome = onQueryOutcome.mock.calls[0]?.[0];
    expect(outcome?.resultCount).toBe(2); // 3 candidates overfetched, 2 returned
    expect(outcome?.topScore).toBe(new RankingPolicy().score(hits[0]!, rankingContext));
  });

  it("a zero-result page carries resultCount 0 and topScore null (the coverage gap case)", async () => {
    const onQueryOutcome = vi.fn();
    const { search } = makeSearch({
      onQueryOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => []) }),
    });

    await search.execute("query", FULL_QUERY_CONTEXT);

    expect(onQueryOutcome).toHaveBeenCalledTimes(1);
    const outcome = onQueryOutcome.mock.calls[0]?.[0];
    expect(outcome?.resultCount).toBe(0);
    expect(outcome?.topScore).toBeNull();
    expect(outcome?.isFirstPage).toBe(true); // a first page with no results IS a coverage signal
  });

  it("carries this request's own HyDE fallback and inference outcome verbatim from the plan metadata", async () => {
    const onQueryOutcome = vi.fn();
    const queryRewriter: QueryRewriter = {
      hypotheticalAnswer: vi.fn(async () => {
        throw new Error("llm unavailable");
      }),
    };
    const { search } = makeSearch({ onQueryOutcome, queryRewriter });

    await search.execute("what is the roadmap?", FULL_QUERY_CONTEXT);

    expect(onQueryOutcome).toHaveBeenCalledTimes(1);
    const outcome = onQueryOutcome.mock.calls[0]?.[0];
    expect(outcome?.hydeFallback).toBe(true); // the mandatory raw-embed fallback was taken
    expect(outcome?.inferenceOutcome).toBe("nothing"); // flag off — no inference was attempted
  });

  it("carries stage 4.5's raw 'applied' RerankOutcome when reranking ran", async () => {
    const onQueryOutcome = vi.fn();
    const reranker = fakeReranker({ scorePairs: vi.fn(async () => [5, 5]) });
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.8 }),
    ];
    const { search } = makeSearch({
      onQueryOutcome,
      rerankEnabled: true,
      reranker,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
      queryPlanner: new QueryPlanner(fixedClassifier({ isSymbolLike: true })),
    });

    await search.execute("query", FULL_QUERY_CONTEXT);

    expect(onQueryOutcome).toHaveBeenCalledTimes(1);
    expect(onQueryOutcome.mock.calls[0]?.[0]?.rerankOutcome).toBe("applied");
  });

  it("a throwing onQueryOutcome never fails the search — the observation is dropped, results still returned", async () => {
    const onQueryOutcome = vi.fn(() => {
      throw new Error("telemetry backend is down");
    });
    const hits = [candidateHit({ ref: { type: "chunk", id: "c0" }, baseScore: 0.9 })];
    const { search } = makeSearch({
      onQueryOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
    });

    // Must resolve, not reject: the InstrumentedChatModel.safeEmit posture —
    // broken telemetry degrades to a dropped observation, never a failed search.
    const result = await search.execute("query", FULL_QUERY_CONTEXT);

    expect(onQueryOutcome).toHaveBeenCalledTimes(1); // attempted exactly once, not retried
    expect(result.results.map((r) => r.ref.id)).toEqual(["c0"]);
    expect(result.nextCursor).toBeUndefined();
  });
});

// Sanity check that the fixture vectors really are 384-dimensional (the
// cursor codec's own invariant) so the cursor-continuation tests above are
// exercising the real packing/unpacking path, not silently short-circuiting.
describe("fixtures", () => {
  it("VECTOR_384 round-trips through the cursor codec", () => {
    const encoded = encodeCursor(VECTOR_384, "hash", { score: 1, ref: { type: "chunk", id: "x" } });
    expectVectorCloseTo(decodeCursor(encoded).vector, VECTOR_384);
  });
});

// docs/plans/plan-workstream-4.md Phase 3a.
describe("buildSearchSourceTypes / readSearchSourceTypesFromEnv (A3)", () => {
  it("off deep-equals the default set, order included", () => {
    expect(buildSearchSourceTypes({ includeSummaries: false })).toEqual(DEFAULT_SEARCH_SOURCE_TYPES);
  });

  it("on appends summary and never mutates the shared default", () => {
    expect(buildSearchSourceTypes({ includeSummaries: true })).toEqual(["chunk", "proposition", "summary"]);
    expect(DEFAULT_SEARCH_SOURCE_TYPES).toEqual(["chunk", "proposition"]);
  });

  it.each([[undefined], [""], ["TRUE"], ["1"], ["yes"], ["false"], [" true"]])(
    "env value %j leaves the default set",
    (value) => {
      expect(readSearchSourceTypesFromEnv({ SEARCH_INCLUDE_SUMMARIES: value })).toEqual(DEFAULT_SEARCH_SOURCE_TYPES);
    },
  );

  it("only the literal 'true' enables summaries", () => {
    expect(readSearchSourceTypesFromEnv({ SEARCH_INCLUDE_SUMMARIES: "true" })).toContain("summary");
  });
});

describe("Search — sourceTypes cursor guard (A12)", () => {
  const manyHits = Array.from({ length: 4 }, (_, i) =>
    candidateHit({ ref: { type: i % 2 === 0 ? "chunk" : "summary", id: `r${i}` }, baseScore: 0.9 - i * 0.1 }),
  );
  const iq = () => fakeIndexQuery({ searchCandidates: vi.fn(async () => manyHits) });

  it("page 1 -> page 2 succeeds under the same non-default set", async () => {
    const sourceTypes = ["chunk", "proposition", "summary"] as const;
    const first = await makeSearch({ sourceTypes: [...sourceTypes], indexQuery: iq() }).search.execute(
      "q",
      NO_CALLER_CONTEXT,
      { limit: 2 },
    );
    expect(first.nextCursor).toBeDefined();

    const second = await makeSearch({ sourceTypes: [...sourceTypes], indexQuery: iq() }).search.execute(
      "q",
      NO_CALLER_CONTEXT,
      { limit: 2, cursor: first.nextCursor },
    );
    expect(second.results.length).toBeGreaterThan(0);
  });

  it("rejects a cursor minted under a different set with InvalidCursorError", async () => {
    const first = await makeSearch({ sourceTypes: ["chunk", "proposition", "summary"], indexQuery: iq() }).search.execute(
      "q",
      NO_CALLER_CONTEXT,
      { limit: 2 },
    );
    await expect(
      makeSearch({ indexQuery: iq() }).search.execute("q", NO_CALLER_CONTEXT, { limit: 2, cursor: first.nextCursor }),
    ).rejects.toThrow(InvalidCursorError);
  });

  it("reports a source-set cursor rejection to onCursorRejected as filter_hash", async () => {
    const first = await makeSearch({ sourceTypes: ["chunk", "proposition", "summary"], indexQuery: iq() }).search.execute(
      "q",
      NO_CALLER_CONTEXT,
      { limit: 2 },
    );
    const onCursorRejected = vi.fn();
    await expect(
      makeSearch({ indexQuery: iq(), onCursorRejected }).search.execute("q", NO_CALLER_CONTEXT, {
        limit: 2,
        cursor: first.nextCursor,
      }),
    ).rejects.toThrow(InvalidCursorError);
    expect(onCursorRejected).toHaveBeenCalledExactlyOnceWith("filter_hash", { hasViewer: false });
  });

  it("rejects a cursor minted for another viewer and reports hasViewer without the viewer value", async () => {
    const first = await makeSearch({ indexQuery: iq() }).search.execute("q", { ...NO_CALLER_CONTEXT, viewer: "a" }, { limit: 2 });
    const onCursorRejected = vi.fn();
    await expect(
      makeSearch({ indexQuery: iq(), onCursorRejected }).search.execute("q", { ...NO_CALLER_CONTEXT, viewer: "b" }, {
        limit: 2,
        cursor: first.nextCursor,
      }),
    ).rejects.toThrow(InvalidCursorError);
    expect(onCursorRejected).toHaveBeenCalledExactlyOnceWith("filter_hash", { hasViewer: true });
  });

  it("reports a garbage cursor as malformed and still throws when the callback throws", async () => {
    const onCursorRejected = vi.fn(() => {
      throw new Error("exporter down");
    });
    const { search } = makeSearch({ onCursorRejected });
    await expect(search.execute("q", NO_CALLER_CONTEXT, { cursor: "not-a-real-cursor" })).rejects.toThrow(InvalidCursorError);
    expect(onCursorRejected).toHaveBeenCalledExactlyOnceWith("malformed", { hasViewer: false });
  });

  it("keeps default-set cursors byte-compatible with the pre-A12 hash", async () => {
    const first = await makeSearch({ indexQuery: iq() }).search.execute("q", NO_CALLER_CONTEXT, { limit: 2 });
    const decoded = decodeCursor(first.nextCursor!);
    expect(decoded.filterHash).toBe(computeFilterHash(toHardFilterContext(NO_CALLER_CONTEXT)));
  });

  it("treats an explicit set equal to the default (as a set) as the default", async () => {
    const first = await makeSearch({ sourceTypes: ["proposition", "chunk"], indexQuery: iq() }).search.execute(
      "q",
      NO_CALLER_CONTEXT,
      { limit: 2 },
    );
    expect(decodeCursor(first.nextCursor!).filterHash).toBe(computeFilterHash(toHardFilterContext(NO_CALLER_CONTEXT)));
  });
});

describe("Search — resultCountBySourceType (R-12)", () => {
  it("reports returned-page counts per source type", async () => {
    const onQueryOutcome = vi.fn();
    const hits = [
      candidateHit({ ref: { type: "chunk", id: "a" }, baseScore: 0.9 }),
      candidateHit({ ref: { type: "summary", id: "b" }, baseScore: 0.8, factContext: null }),
      candidateHit({ ref: { type: "summary", id: "c" }, baseScore: 0.7, factContext: null }),
    ];
    const { search } = makeSearch({
      sourceTypes: ["chunk", "proposition", "summary"],
      onQueryOutcome,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => hits) }),
    });

    await search.execute("q", NO_CALLER_CONTEXT, { limit: 10 });

    expect(onQueryOutcome.mock.calls[0]![0].resultCountBySourceType).toEqual({ chunk: 1, summary: 2 });
  });
});

describe("Search — null-fact_context aggregates (R-6, T8, R1)", () => {
  it("scores a null-factContext summary finitely at neutral multipliers, and an aggregate outranks a demoted lower-trust fact at equal base score", async () => {
    const demoted = candidateHit({
      ref: { type: "chunk", id: "old" },
      baseScore: 0.8,
      factContext: { ...BASE_FACT_CONTEXT, epistemicStatus: "opinion", trustTier: 3 },
    });
    const aggregate = candidateHit({ ref: { type: "summary", id: "agg" }, baseScore: 0.8, factContext: null });
    const { search } = makeSearch({
      sourceTypes: ["chunk", "proposition", "summary"],
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [demoted, aggregate]) }),
    });

    const result = await search.execute("q", NO_CALLER_CONTEXT, { limit: 10 });

    const agg = result.results.find((r) => r.ref.id === "agg")!;
    expect(Number.isFinite(agg.score)).toBe(true);
    expect(agg.score).toBeCloseTo(0.8, 5);
    // R1 detector: records that a null-context aggregate (neutral 1.0) is NOT
    // demoted below a retracted fact — the exposure the eval gate polices.
    expect(result.results[0]!.ref.id).toBe("agg");
  });

  it("passes null-factContext aggregates through rerank without throwing", async () => {
    const reranker = fakeReranker({ scorePairs: vi.fn(async (_q: string, docs: string[]) => docs.map(() => 0.5)) as never });
    const aggregate = candidateHit({ ref: { type: "summary", id: "agg" }, baseScore: 0.8, factContext: null });
    const { search } = makeSearch({
      sourceTypes: ["chunk", "proposition", "summary"],
      reranker,
      rerankEnabled: true,
      indexQuery: fakeIndexQuery({ searchCandidates: vi.fn(async () => [aggregate]) }),
    });

    const result = await search.execute("q", NO_CALLER_CONTEXT, { limit: 10 });

    expect(result.results).toHaveLength(1);
    expect(Number.isFinite(result.results[0]!.score)).toBe(true);
  });
});

describe("Search — queryActivity recording", () => {
  const symbolPlanner = () => new QueryPlanner(fixedClassifier({ isSymbolLike: true }));

  it("records one ok sample with tenant and duration, and no query text", async () => {
    const record = vi.fn();
    const { search } = makeSearch({ queryPlanner: symbolPlanner(), queryActivity: { record } });
    await search.execute("secret query text", FULL_QUERY_CONTEXT);
    expect(record).toHaveBeenCalledTimes(1);
    const sample = record.mock.calls[0][0];
    expect(Object.keys(sample).sort()).toEqual(["durationMs", "failed", "tenantId"]);
    expect(sample).toMatchObject({ tenantId: FULL_QUERY_CONTEXT.tenantId, failed: false });
    expect(JSON.stringify(sample)).not.toContain("secret query text");
    expect(sample.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("records failed:true when execute throws, and still rethrows", async () => {
    const record = vi.fn();
    const embedder: Embedder = { embed: vi.fn(async () => { throw new Error("boom"); }), dimensions: 384, model: "fake" };
    const { search } = makeSearch({ embedder, queryPlanner: symbolPlanner(), queryActivity: { record } });
    await expect(search.execute("q", FULL_QUERY_CONTEXT)).rejects.toThrow();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ failed: true }));
  });

  it("does not count a client's malformed cursor as a failed query, and still rethrows", async () => {
    const record = vi.fn();
    const { search } = makeSearch({ queryPlanner: symbolPlanner(), queryActivity: { record } });
    await expect(search.execute("q", FULL_QUERY_CONTEXT, { cursor: "not-a-real-cursor" })).rejects.toThrow(InvalidCursorError);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ failed: false }));
  });

  it("a throwing recorder never fails the search", async () => {
    const queryActivity = { record: () => { throw new Error("recorder down"); } };
    const { search } = makeSearch({ queryPlanner: symbolPlanner(), queryActivity });
    await expect(search.execute("q", FULL_QUERY_CONTEXT)).resolves.toBeDefined();
  });
});
