// plan-workstream-6.md Phase 6: multi-query retrieval behind
// SEARCH_MULTI_QUERY, against faked ports (rule-testing rule 4).
import type { Embedder } from "@knowhow/embedding";
import type { QueryRewriter } from "@knowhow/enrichment";
import type { CandidateHit, IndexQuery, SearchCandidatesRequest } from "@knowhow/indexing";
import type { Reranker } from "@knowhow/reranking";
import { describe, expect, it, vi } from "vitest";

import { decodeCursor, InvalidCursorError } from "../domain/cursor.js";
import { SearchUnavailable } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import { type QueryClassification, QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { ARM_CONCURRENCY } from "./arms.js";
import { Search, type SearchDeps } from "./search.js";

const CTX: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
};

// Vector identity = its first component, set from the embedded text's length.
const vec = (n: number): number[] => Array.from({ length: 384 }, (_, i) => (i === 0 ? n : 0));
const hit = (id: string, baseScore: number): CandidateHit =>
  ({
    ref: { type: "chunk", id },
    content: id,
    baseScore,
    summary: null,
    matchedExcerpt: null,
    conflictFlag: null,
    factContext: {
      scopes: ["global"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null,
      epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
    },
  }) as unknown as CandidateHit;

function embedder(fail: (text: string) => boolean = () => false): Embedder & { embed: ReturnType<typeof vi.fn> } {
  return {
    dimensions: 384,
    model: "fake",
    embed: vi.fn(async (text: string) => {
      if (fail(text)) throw new Error("embed down");
      return vec(text.length);
    }),
  };
}

function rewriter(answer: string, rewrites?: string[]): QueryRewriter & { hypotheticalAnswer: ReturnType<typeof vi.fn> } {
  return { hypotheticalAnswer: vi.fn(async () => ({ answer, ...(rewrites ? { rewrites } : {}) })) };
}

type Handler = (req: SearchCandidatesRequest) => Promise<CandidateHit[]>;
function indexQuery(handler: Handler): IndexQuery {
  return {
    searchCandidates: vi.fn(handler),
    relatedEntitiesFor: vi.fn(async () => ({})),
  } as unknown as IndexQuery;
}

const reranker = { scorePairs: vi.fn(), model: "r" } as unknown as Reranker;
const classifier = (c: Partial<QueryClassification> = {}) =>
  new QueryPlanner({ classify: () => ({ isSymbolLike: false, isQuestionShaped: false, ...c }) });

function make(deps: Partial<SearchDeps> & { indexQuery: IndexQuery; embedder?: Embedder; queryRewriter?: QueryRewriter }) {
  return new Search({
    embedder: deps.embedder ?? embedder(),
    queryRewriter: deps.queryRewriter ?? rewriter("hypothetical"),
    queryPlanner: classifier(),
    rankingPolicy: new RankingPolicy(),
    reranker,
    ...deps,
  });
}

const calls = (iq: IndexQuery) => vi.mocked(iq.searchCandidates).mock.calls.map((c) => c[0]);
// A "hypothetical" answer is 12 chars; rewrites "r1"/"r22" are 2/3 chars.
const byVector: Handler = async (req) => {
  const n = req.vector[0];
  return n === 12 ? [hit("a", 0.9)] : n === 2 ? [hit("b", 0.8)] : n === 3 ? [hit("c", 0.7)] : [];
};

describe("Search multi-query (Phase 6)", () => {
  it("flag off: one retrieval and no `expand` option even when the model emits rewrites", async () => {
    const iq = indexQuery(byVector);
    const qr = rewriter("hypothetical", ["r1"]);
    const result = await make({ indexQuery: iq, queryRewriter: qr }).execute("q", CTX);
    expect(calls(iq)).toHaveLength(1);
    expect(qr.hypotheticalAnswer.mock.calls[0]).toHaveLength(2);
    expect(result.results.map((r) => r.ref.id)).toEqual(["a"]);
    expect(result.plan.armWins).toBeUndefined();
  });

  it("flag on: N+1 retrievals, original queryText on every arm, per-arm vectors, fused pool", async () => {
    const iq = indexQuery(byVector);
    const qr = rewriter("hypothetical", ["r1", "r22"]);
    const result = await make({ indexQuery: iq, queryRewriter: qr, multiQueryRewrites: 2 }).execute("orig", CTX);
    const c = calls(iq);
    expect(c).toHaveLength(3);
    expect(c.map((r) => r.vector[0]!).sort((x, y) => x - y)).toEqual([2, 3, 12]);
    expect(c.every((r) => r.queryText === "orig")).toBe(true);
    expect(qr.hypotheticalAnswer).toHaveBeenCalledWith("orig", CTX.tenantId, { expand: 2 });
    expect(result.results.map((r) => r.ref.id).sort()).toEqual(["a", "b", "c"]);
    expect(result.plan.armWins?.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it("records the winning arm per returned row, parallel to results", async () => {
    const iq = indexQuery(byVector);
    const result = await make({ indexQuery: iq, queryRewriter: rewriter("hypothetical", ["r1", "r22"]), multiQueryRewrites: 2 }).execute("orig", CTX);
    expect(result.plan.rowArms).toHaveLength(result.results.length);
    expect(new Set(result.plan.rowArms)).toEqual(new Set([0, 1, 2]));
  });

  it("drops over-long, non-string and case-insensitive duplicate rewrites so the minted cursor stays decodable", async () => {
    const iq = indexQuery(async (req) => Array.from({ length: 60 }, (_, i) => hit(`h${req.vector[0]}-${i}`, 1 - i / 100)));
    const qr = rewriter("hypothetical", ["x".repeat(301), 5 as unknown as string, "ORIG", "Alpha", "alpha", "beta"]);
    const result = await make({ indexQuery: iq, queryRewriter: qr, multiQueryRewrites: 3 }).execute("orig", CTX, { limit: 5 });
    expect(decodeCursor(result.nextCursor!).rewrites).toEqual(["Alpha", "beta"]);
  });

  it("symbol-like queries stay single-arm", async () => {
    const iq = indexQuery(byVector);
    const qr = rewriter("hypothetical", ["r1"]);
    await make({ indexQuery: iq, queryRewriter: qr, queryPlanner: classifier({ isSymbolLike: true }), multiQueryRewrites: 2 }).execute("foo_bar", CTX);
    expect(calls(iq)).toHaveLength(1);
    expect(qr.hypotheticalAnswer).not.toHaveBeenCalled();
  });

  it("routing on: lookup is single-arm, standard is single-arm, complex expands", async () => {
    for (const [route, arms] of [["lookup", 1], ["standard", 1], ["complex", 2]] as const) {
      const iq = indexQuery(byVector);
      await make({
        indexQuery: iq,
        queryRewriter: rewriter("hypothetical", ["r1"]),
        queryPlanner: classifier({ route }),
        adaptiveRouting: true,
        multiQueryRewrites: 1,
      }).execute("q", CTX);
      expect(calls(iq)).toHaveLength(arms);
    }
  });

  it("routing off: a would-be lookup query is expanded (D5)", async () => {
    const iq = indexQuery(byVector);
    await make({
      indexQuery: iq,
      queryRewriter: rewriter("hypothetical", ["r1"]),
      queryPlanner: classifier({ route: "lookup" }),
      multiQueryRewrites: 1,
    }).execute("q", CTX);
    expect(calls(iq)).toHaveLength(2);
  });

  it("page 1: a failed extra embed drops that arm, mints only used texts, and reports the drop", async () => {
    const iq = indexQuery(async (req) => (req.vector[0] === 12 ? Array.from({ length: 30 }, (_, i) => hit(`a${String(i).padStart(2, "0")}`, 0.9 - i / 100)) : []));
    const onQueryOutcome = vi.fn();
    const result = await make({
      indexQuery: iq,
      embedder: embedder((t) => t === "bad"),
      queryRewriter: rewriter("hypothetical", ["r1", "bad"]),
      multiQueryRewrites: 2,
      onQueryOutcome,
    }).execute("q", CTX, { limit: 5 });
    expect(calls(iq)).toHaveLength(2);
    expect(decodeCursor(result.nextCursor!).rewrites).toEqual(["r1"]);
    const outcome = onQueryOutcome.mock.calls[0]![0];
    expect([outcome.queryArms, outcome.requestedArms]).toEqual([2, 3]);
    expect([outcome.droppedEmbedArms, outcome.droppedRetrievalArms]).toEqual([1, 0]);
    expect(outcome.rewriteYield).toBe("full");
  });

  it("page 1: a failed extra retrieval is reported as a retrieval drop, not an embed drop", async () => {
    const iq = indexQuery(async (req) => {
      if (req.vector[0] === 2) throw new Error("db");
      return [hit("a", 0.9)];
    });
    const onQueryOutcome = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await make({ indexQuery: iq, queryRewriter: rewriter("hypothetical", ["r1"]), multiQueryRewrites: 1, onQueryOutcome }).execute("q", CTX);
    const outcome = onQueryOutcome.mock.calls[0]![0];
    expect([outcome.droppedEmbedArms, outcome.droppedRetrievalArms]).toEqual([0, 1]);
    expect(warn).toHaveBeenCalledWith("search: multi-query arms dropped", expect.objectContaining({ droppedRetrievalArms: 1 }));
    warn.mockRestore();
  });

  it.each([
    [["r1", "r2"], "full"],
    [["r1"], "partial"],
    [undefined, "none"],
  ] as const)("page 1: rewriteYield for rewrites %j is %s when 2 were asked", async (rewrites, expected) => {
    const onQueryOutcome = vi.fn();
    await make({
      indexQuery: indexQuery(byVector),
      queryRewriter: rewriter("hypothetical", rewrites ? [...rewrites] : undefined),
      multiQueryRewrites: 2,
      onQueryOutcome,
    }).execute("q", CTX);
    expect(onQueryOutcome.mock.calls[0]![0].rewriteYield).toBe(expected);
  });

  it("rewriteYield is absent with multi-query off", async () => {
    const onQueryOutcome = vi.fn();
    await make({ indexQuery: indexQuery(byVector), queryRewriter: rewriter("hypothetical"), onQueryOutcome }).execute("q", CTX);
    expect(onQueryOutcome.mock.calls[0]![0].rewriteYield).toBeUndefined();
  });

  it("classifiedRoute carries the classifier's route even with routing off", async () => {
    const onQueryOutcome = vi.fn();
    await make({ indexQuery: indexQuery(byVector), queryPlanner: classifier({ route: "complex" }), onQueryOutcome }).execute("q", CTX);
    const outcome = onQueryOutcome.mock.calls[0]![0];
    expect([outcome.route, outcome.classifiedRoute]).toEqual(["off", "complex"]);
  });

  it("page 1: rewrites are deduped with whitespace collapsed, against each other and the query", async () => {
    const iq = indexQuery(byVector);
    await make({
      indexQuery: iq,
      queryRewriter: rewriter("hypothetical", ["r1", "R1", "  r1  ", "my   query", "MY query"]),
      multiQueryRewrites: 4,
    }).execute("my query", CTX);
    // primary + "r1" only: the whitespace variants of r1 and of the query are dropped.
    expect(calls(iq)).toHaveLength(2);
  });

  it("page 1: a synchronously throwing embed drops only that arm, not the HyDE primary", async () => {
    const iq = indexQuery(byVector);
    const emb = embedder();
    const real = emb.embed.getMockImplementation()! as (t: string) => Promise<number[]>;
    emb.embed.mockImplementation(((t: string) => {
      if (t === "bad") throw new Error("sync boom");
      return real(t);
    }) as never);
    const result = await make({
      indexQuery: iq,
      embedder: emb,
      queryRewriter: rewriter("hypothetical", ["r1", "bad"]),
      multiQueryRewrites: 2,
    }).execute("q", CTX);
    const vectors = calls(iq).map((r) => r.vector[0]!).sort((x, y) => x - y);
    expect(vectors).toEqual([2, 12]); // r1 arm + HyDE primary (12 = answer length); no raw fallback (1)
    expect(result.results.map((r) => r.ref.id).sort()).toEqual(["a", "b"]);
  });

  it("page 1: a failing extra retrieval is dropped, the primary still answers", async () => {
    const iq = indexQuery(async (req) => {
      if (req.vector[0] === 2) throw new Error("db");
      return [hit("a", 0.9)];
    });
    const result = await make({ indexQuery: iq, queryRewriter: rewriter("hypothetical", ["r1"]), multiQueryRewrites: 1 }).execute("q", CTX);
    expect(result.results.map((r) => r.ref.id)).toEqual(["a"]);
  });

  it("page 1: a failing HyDE-answer embed falls back to the raw query with no extra arms, and the search still succeeds", async () => {
    const onQueryOutcome = vi.fn();
    const result = await make({
      embedder: embedder((t) => t === "hypothetical"),
      indexQuery: indexQuery(async () => [hit("a", 0.9)]),
      queryRewriter: rewriter("hypothetical", ["r1"]),
      multiQueryRewrites: 1,
      onQueryOutcome,
    }).execute("q", CTX);
    expect(result.results.map((r) => r.ref.id)).toEqual(["a"]);
    const outcome = onQueryOutcome.mock.calls[0]![0];
    expect([outcome.queryArms, outcome.requestedArms, outcome.rewriteYield]).toEqual([1, 1, undefined]);
  });

  it("page 1: a failing primary retrieval is SearchUnavailable", async () => {
    const iq = indexQuery(async (req) => {
      if (req.vector[0] === 12) throw new Error("db");
      return [hit("b", 0.9)];
    });
    await expect(
      make({ indexQuery: iq, queryRewriter: rewriter("hypothetical", ["r1"]), multiQueryRewrites: 1 }).execute("q", CTX),
    ).rejects.toBeInstanceOf(SearchUnavailable);
  });

  describe("continuation", () => {
    const many = (prefix: string, n: number, top: number) =>
      Array.from({ length: n }, (_, i) => hit(`${prefix}${String(i).padStart(2, "0")}`, top - i / 1000));
    const pooled: Handler = async (req) => (req.vector[0] === 12 ? many("a", 20, 0.9) : many("b", 20, 0.8));

    async function page1(deps: Partial<SearchDeps> = {}) {
      const iq = indexQuery(pooled);
      const s = make({ indexQuery: iq, queryRewriter: rewriter("hypothetical", ["r1"]), multiQueryRewrites: 1, ...deps });
      const first = await s.execute("q", CTX, { limit: 5 });
      return { first, s, iq };
    }

    it("makes zero rewriter calls, N embeds and N+1 retrievals equal to page 1's", async () => {
      const emb = embedder();
      const qr = rewriter("hypothetical", ["r1"]);
      const iq1 = indexQuery(pooled);
      const s = make({ indexQuery: iq1, embedder: emb, queryRewriter: qr, multiQueryRewrites: 1 });
      const first = await s.execute("q", CTX, { limit: 5 });
      const embedsAfterPage1 = emb.embed.mock.calls.length;
      qr.hypotheticalAnswer.mockClear();
      await s.execute("q", CTX, { limit: 5, cursor: first.nextCursor });
      expect(qr.hypotheticalAnswer).not.toHaveBeenCalled();
      expect(emb.embed.mock.calls.length - embedsAfterPage1).toBe(1);
      const c = calls(iq1);
      expect(c).toHaveLength(4);
      const sig = (r: SearchCandidatesRequest) => [r.vector[0], r.queryText];
      expect(c.slice(2).map(sig).sort()).toEqual(c.slice(0, 2).map(sig).sort());
    });

    it("a failed re-embed is SearchUnavailable, not a drop", async () => {
      const { first, iq } = await page1();
      const s2 = make({ indexQuery: iq, embedder: embedder((t) => t === "r1"), multiQueryRewrites: 1 });
      await expect(s2.execute("q", CTX, { limit: 5, cursor: first.nextCursor })).rejects.toBeInstanceOf(SearchUnavailable);
    });

    it("an extra arm rejecting (after retry) is SearchUnavailable with no cursor", async () => {
      const { first } = await page1();
      const iq2 = indexQuery(async (req) => {
        if (req.vector[0] === 2) throw new Error("db");
        return many("a", 20, 0.9);
      });
      const s2 = make({ indexQuery: iq2, multiQueryRewrites: 1 });
      await expect(s2.execute("q", CTX, { limit: 5, cursor: first.nextCursor })).rejects.toBeInstanceOf(SearchUnavailable);
    });

    it("rejects a rewrites cursor above the cap before any embed or retrieval", async () => {
      const { first } = await page1();
      const emb = embedder();
      const iq2 = indexQuery(pooled);
      // Switch unset: cap defaults to 0.
      const s2 = make({ indexQuery: iq2, embedder: emb });
      await expect(s2.execute("q", CTX, { limit: 5, cursor: first.nextCursor })).rejects.toBeInstanceOf(InvalidCursorError);
      expect(emb.embed).not.toHaveBeenCalled();
      expect(iq2.searchCandidates).not.toHaveBeenCalled();
    });

    it("SEARCH_MULTI_QUERY=1 (default cap 1) rejects a cursor carrying 2 rewrites as malformed before any embed or retrieval", async () => {
      const { first } = await page1({
        queryRewriter: rewriter("hypothetical", ["r1", "r22"]),
        multiQueryRewrites: 2,
        indexQuery: indexQuery(async (req) => (req.vector[0] === 12 ? many("a", 20, 0.9) : many("b", 20, 0.8))),
      });
      expect(decodeCursor(first.nextCursor!).rewrites).toHaveLength(2);
      const emb = embedder();
      const iq2 = indexQuery(pooled);
      await expect(
        make({ indexQuery: iq2, embedder: emb, multiQueryRewrites: 1 }).execute("q", CTX, { limit: 5, cursor: first.nextCursor }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
      expect(emb.embed).not.toHaveBeenCalled();
      expect(iq2.searchCandidates).not.toHaveBeenCalled();
    });

    it("a cursor minted at N=2 continued with switch 0 and continuationMax 2 makes exactly 3 searchCandidates calls", async () => {
      const { first } = await page1({
        queryRewriter: rewriter("hypothetical", ["r1", "r22"]),
        multiQueryRewrites: 2,
        indexQuery: indexQuery(async (req) => (req.vector[0] === 12 ? many("a", 20, 0.9) : many("b", 20, 0.8))),
      });
      const iq2 = indexQuery(pooled);
      await make({ indexQuery: iq2, multiQueryRewrites: 0, multiQueryContinuationMax: 2 }).execute("q", CTX, {
        limit: 5,
        cursor: first.nextCursor,
      });
      expect(calls(iq2)).toHaveLength(3);
    });

    it("the continuation cap lets a drain-window server (switch 0) finish a minted cursor", async () => {
      const { first } = await page1();
      const iq2 = indexQuery(pooled);
      const s2 = make({ indexQuery: iq2, multiQueryRewrites: 0, multiQueryContinuationMax: 1 });
      await s2.execute("q", CTX, { limit: 5, cursor: first.nextCursor });
      expect(calls(iq2)).toHaveLength(2);
    });
  });

  it("arm concurrency reaches exactly ARM_CONCURRENCY (4 arms) and no call leaks past settlement", async () => {
    let inFlight = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const iq = indexQuery(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // The first ARM_CONCURRENCY arms park here; the gate opens once they have all arrived.
      if (inFlight >= ARM_CONCURRENCY) release();
      await gate;
      await Promise.resolve();
      inFlight--;
      return [hit("a", 0.5)];
    });
    await make({ indexQuery: iq, queryRewriter: rewriter("hypothetical", ["r1", "r22", "r333"]), multiQueryRewrites: 3 }).execute("q", CTX);
    expect(calls(iq)).toHaveLength(4);
    expect(peak).toBe(ARM_CONCURRENCY);
    expect(inFlight).toBe(0);
  });

  it("a page-1 dropped arm leaves resultCount/topScore intact (zero-result classification unchanged)", async () => {
    const run = async (extra: boolean) => {
      const onQueryOutcome = vi.fn();
      // The extra arm (vector 2) fails; the primary returns two hits either way.
      const iq = indexQuery(async (req) => {
        if (req.vector[0] === 2) throw new Error("db");
        return [hit("a", 0.9), hit("b", 0.8)];
      });
      await make({
        indexQuery: iq,
        queryRewriter: rewriter("hypothetical", ["r1"]),
        multiQueryRewrites: extra ? 1 : 0,
        onQueryOutcome,
      }).execute("q", CTX);
      return onQueryOutcome.mock.calls[0]![0];
    };
    const single = await run(false);
    const dropped = await run(true);
    expect([single.queryArms, dropped.queryArms]).toEqual([1, 1]); // the extra arm really was dropped
    expect(dropped.resultCount).toBe(2);
    expect(dropped.topScore).toBeGreaterThan(0);
    expect([dropped.resultCount, dropped.topScore]).toEqual([single.resultCount, single.topScore]);
  });

  it("the outcome payload carries arm counts only, never rewrite text", async () => {
    const onQueryOutcome = vi.fn();
    await make({
      indexQuery: indexQuery(byVector),
      queryRewriter: rewriter("hypothetical", ["secret rewrite"]),
      multiQueryRewrites: 1,
      onQueryOutcome,
    }).execute("q", CTX);
    expect(JSON.stringify(onQueryOutcome.mock.calls[0]![0])).not.toContain("secret rewrite");
  });
});
