// Unit tests for SynthesizeAnswer (docs/plans/plan-complete-wiki.md "Phase 2
// — SynthesizeAnswer search/app use case + composition-root wiring").
//
// Testing-boundary note (Phase 2's own, from the plan): `Search` is a type
// THIS SAME MODULE owns — rule-testing rule 4 forbids mocking it directly
// here. Every case below therefore drives `SynthesizeAnswer` through a REAL
// `Search` instance backed by a FAKED `IndexQuery` (the actual cross-module
// port `Search` depends on, and the same fake boundary `search.test.ts`
// itself already uses to test `Search`'s own zero-result/error paths) —
// never a hand-mocked `Search`. `makeRealSearch` below forces the "raw"
// embed strategy (a fixed classifier reporting `isSymbolLike: true`) so no
// case here needs to fake `QueryRewriter`'s HyDE round-trip at all — that
// machinery is `search.test.ts`'s own concern, already covered there.
import type { AnswerSynthesizer } from "@knowhow/enrichment";
import { AnswerSynthesisResponseShapeError } from "@knowhow/enrichment";
import type { CandidateHit, FactContext, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { SearchUnavailable } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import { type QueryClassification, type QueryClassifier, QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { Search } from "./search.js";
import { DEFAULT_MIN_ANSWER_SCORE, DEFAULT_MIN_ANSWER_SOURCES, SynthesizeAnswer } from "./synthesize-answer.js";

const QUERY_CONTEXT: QueryContext = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  asOf: "2026-01-01T00:00:00Z",
  accessLevel: "internal",
  includeSuperseded: false,
};

// Every multiplier RankingPolicy applies resolves to exactly 1.0 against
// this factContext + QUERY_CONTEXT (no caller scopes -> scopeNoFilter.global;
// effectiveFrom set -> no staleness decay; no caller env/region -> match;
// no caller/fact components -> neutral) EXCEPT epistemicStatus, which each
// test below sets explicitly where the multiplier matters — so final_score
// is deterministically `baseScore * epistemicWeight`.
function neutralFactContext(overrides: Partial<FactContext> = {}): FactContext {
  return {
    scopes: ["global"],
    assertedAt: "2026-01-01T00:00:00Z",
    effectiveFrom: "2026-01-01T00:00:00Z",
    effectiveUntil: null,
    recurrence: null,
    epistemicStatus: "stated",
    trustTier: 1,
    sensitivity: "internal",
    environment: null,
    region: null,
    components: [],
    ...overrides,
  };
}

function candidateHit(overrides: Partial<CandidateHit> & { ref: CandidateHit["ref"] }): CandidateHit {
  return {
    content: "some content",
    baseScore: 1.0,
    summary: null,
    matchedExcerpt: null,
    factContext: neutralFactContext(),
    conflictFlag: null,
    llmEnrichment: true,
    ...overrides,
  };
}

function fixedRawClassifier(): QueryClassifier {
  const classification: QueryClassification = { isSymbolLike: true, isQuestionShaped: false };
  return { classify: () => classification };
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

/** Real `Search`, forced onto the "raw" embed strategy so no case here needs
 * to fake `QueryRewriter` at all (`hypotheticalAnswer` throws if ever
 * called, catching an accidental "hyde" classification in this file's own
 * fixtures). */
function makeRealSearchWithIndexQuery(indexQuery: IndexQuery): Search {
  return new Search({
    embedder: { embed: vi.fn(async () => [0.1, 0.2, 0.3]), dimensions: 3, model: "fake-embedder-v1" },
    queryRewriter: {
      hypotheticalAnswer: vi.fn(() => {
        throw new Error("queryRewriter must not be called on the raw-strategy path this file's fixtures force");
      }),
    },
    indexQuery,
    queryPlanner: new QueryPlanner(fixedRawClassifier()),
    rankingPolicy: new RankingPolicy(),
    // rerankEnabled left unset (stage 4.5 disabled) — this file's fixtures
    // are unrelated to reranking, so scorePairs must never be called.
    reranker: {
      scorePairs: vi.fn(() => {
        throw new Error("reranker must not be called with rerankEnabled unset");
      }),
      model: "fake-reranker-v1",
    },
  });
}

function makeRealSearch(candidates: CandidateHit[] = []): Search {
  return makeRealSearchWithIndexQuery(fakeIndexQuery({ searchCandidates: vi.fn(async () => candidates) }));
}

function fakeAnswerSynthesizer(
  impl: AnswerSynthesizer["synthesizeAnswer"],
): AnswerSynthesizer & { synthesizeAnswer: ReturnType<typeof vi.fn> } {
  return { synthesizeAnswer: vi.fn(impl) };
}

describe("SynthesizeAnswer — no_results short-circuit", () => {
  it("returns no_results and never calls AnswerSynthesizer when Search finds zero results", async () => {
    const search = makeRealSearch([]);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "abstained", reason: "unused" }));
    const onOutcome = vi.fn();
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, onOutcome });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(result).toEqual({ status: "no_results" });
    expect(answerSynthesizer.synthesizeAnswer).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith("no_results");
  });
});

describe("SynthesizeAnswer — pre-model source floor", () => {
  it("abstains without calling the model when result count is below DEFAULT_MIN_ANSWER_SOURCES but score is fine", async () => {
    expect(DEFAULT_MIN_ANSWER_SOURCES).toBeGreaterThan(1);
    const search = makeRealSearch([candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 1.0 })]);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "abstained", reason: "unused" }));
    const onOutcome = vi.fn();
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, onOutcome });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(result).toEqual({ status: "abstained", reason: "insufficient_sources" });
    expect(answerSynthesizer.synthesizeAnswer).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith("abstained");
  });

  it("abstains without calling the model when score is below DEFAULT_MIN_ANSWER_SCORE but count is fine", async () => {
    const lowScoreCandidates: CandidateHit[] = [
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 0.05 }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: 0.05 }),
    ];
    const search = makeRealSearch(lowScoreCandidates);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "abstained", reason: "unused" }));
    const onOutcome = vi.fn();
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, onOutcome });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(result).toEqual({ status: "abstained", reason: "insufficient_sources" });
    expect(answerSynthesizer.synthesizeAnswer).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith("abstained");
  });

  it("proceeds to the model when count and score are EXACTLY at the floor (the boundary case)", async () => {
    const atFloorCandidates: CandidateHit[] = [
      candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: DEFAULT_MIN_ANSWER_SCORE }),
      candidateHit({ ref: { type: "chunk", id: "c2" }, baseScore: DEFAULT_MIN_ANSWER_SCORE }),
    ];
    expect(atFloorCandidates).toHaveLength(DEFAULT_MIN_ANSWER_SOURCES);
    const search = makeRealSearch(atFloorCandidates);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "answered", answer: "ok", citedKeys: [] }));
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(answerSynthesizer.synthesizeAnswer).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: "answered", answer: "ok", citations: [] });
  });
});

describe("SynthesizeAnswer — ScoredResult -> AnswerSynthesisSource mapping", () => {
  it("maps citationKey/title/content precedence and epistemicStatus for each above-floor result", async () => {
    // final_score: A = 1.0 (baseScore) * 0.7 (epistemic "opinion") = 0.7;
    // B = 0.5 (baseScore) * 1.0 (epistemic "stated") = 0.5 — A ranks first,
    // deterministically, so this test doesn't have to sort-independently
    // assert the call args.
    const longContent = "x".repeat(120);
    const candidates: CandidateHit[] = [
      candidateHit({
        ref: { type: "chunk", id: "c1" },
        baseScore: 1.0,
        summary: "Chunk summary A",
        content: "Chunk content A",
        factContext: neutralFactContext({ epistemicStatus: "opinion" }),
      }),
      candidateHit({
        ref: { type: "proposition", id: "p2" },
        baseScore: 0.5,
        summary: null, // no summary -> title falls back to a truncated content, same as GetPage's own precedence
        content: longContent,
        factContext: neutralFactContext({ epistemicStatus: "stated" }),
      }),
    ];
    const search = makeRealSearch(candidates);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "abstained", reason: "unused" }));
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer });

    await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(answerSynthesizer.synthesizeAnswer).toHaveBeenCalledWith(
      {
        query: "what is the roadmap",
        sources: [
          { citationKey: "chunk:c1", title: "Chunk summary A", content: "Chunk content A", epistemicStatus: "opinion" },
          {
            citationKey: "proposition:p2",
            title: `${longContent.slice(0, 79)}…`,
            content: longContent,
            epistemicStatus: "stated",
          },
        ],
      },
      QUERY_CONTEXT.tenantId,
    );
  });
});

describe("SynthesizeAnswer — model outcomes", () => {
  const twoAboveFloorCandidates: CandidateHit[] = [
    candidateHit({ ref: { type: "chunk", id: "c1" }, baseScore: 1.0, summary: "Source one" }),
    candidateHit({ ref: { type: "proposition", id: "p2" }, baseScore: 0.9, summary: "Source two" }),
  ];

  it("resolves every citedKeys entry back to a full AnswerCitation (including quote/trustTier/epistemicStatus) on an answered outcome", async () => {
    const candidates: CandidateHit[] = [
      candidateHit({
        ref: { type: "chunk", id: "c1" },
        baseScore: 1.0,
        summary: "Source one",
        content: "Chunk content one",
        matchedExcerpt: "excerpt one",
        factContext: neutralFactContext({ trustTier: 2, epistemicStatus: "decided" }),
      }),
      candidateHit({
        ref: { type: "proposition", id: "p2" },
        baseScore: 0.9,
        summary: "Source two",
        content: "Chunk content two",
        matchedExcerpt: null,
        factContext: null,
      }),
    ];
    const search = makeRealSearch(candidates);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({
      status: "answered",
      answer: "The roadmap covers X[^chunk:c1] and Y[^proposition:p2].",
      citedKeys: ["chunk:c1", "proposition:p2"],
    }));
    const onOutcome = vi.fn();
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, onOutcome });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(result).toEqual({
      status: "answered",
      answer: "The roadmap covers X[^chunk:c1] and Y[^proposition:p2].",
      citations: [
        {
          citationKey: "chunk:c1",
          ref: { type: "chunk", id: "c1" },
          title: "Source one",
          quote: "excerpt one",
          trustTier: 2,
          epistemicStatus: "decided",
        },
        {
          citationKey: "proposition:p2",
          ref: { type: "proposition", id: "p2" },
          title: "Source two",
          quote: "Chunk content two",
          trustTier: null,
          epistemicStatus: null,
        },
      ],
    });
    expect(onOutcome).toHaveBeenCalledWith("answered");
  });

  it("passes an abstained model outcome through verbatim, counted as abstained (not synthesis_failed)", async () => {
    const search = makeRealSearch(twoAboveFloorCandidates);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({
      status: "abstained",
      reason: "the sources conflict without a clear resolution",
    }));
    const onOutcome = vi.fn();
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, onOutcome });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(result).toEqual({ status: "abstained", reason: "the sources conflict without a clear resolution" });
    expect(onOutcome).toHaveBeenCalledWith("abstained");
    expect(onOutcome).not.toHaveBeenCalledWith("synthesis_failed");
  });

  it("degrades to abstained/synthesis_unavailable, counted as synthesis_failed, when the model exceeds its timeout budget", async () => {
    vi.useFakeTimers();
    try {
      const search = makeRealSearch(twoAboveFloorCandidates);
      const answerSynthesizer = fakeAnswerSynthesizer(() => new Promise<never>(() => {})); // never resolves
      const onOutcome = vi.fn();
      const useCase = new SynthesizeAnswer({ search, answerSynthesizer, timeoutMs: 10, onOutcome });

      const resultPromise = useCase.execute("what is the roadmap", QUERY_CONTEXT);
      await vi.advanceTimersByTimeAsync(15);
      const result = await resultPromise;

      expect(result).toEqual({ status: "abstained", reason: "synthesis_unavailable" });
      expect(onOutcome).toHaveBeenCalledWith("synthesis_failed");
      expect(onOutcome).not.toHaveBeenCalledWith("abstained");
    } finally {
      vi.useRealTimers();
    }
  });

  it("degrades to abstained/synthesis_unavailable, counted as synthesis_failed, when the model throws AnswerSynthesisResponseShapeError", async () => {
    const search = makeRealSearch(twoAboveFloorCandidates);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => {
      throw new AnswerSynthesisResponseShapeError("citedKeys referenced an unknown key");
    });
    const onOutcome = vi.fn();
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, onOutcome });

    const result = await useCase.execute("what is the roadmap", QUERY_CONTEXT);

    expect(result).toEqual({ status: "abstained", reason: "synthesis_unavailable" });
    expect(onOutcome).toHaveBeenCalledWith("synthesis_failed");
  });
});

describe("SynthesizeAnswer — hard failure propagation", () => {
  it("propagates SearchUnavailable when the underlying Search.execute call fails, rather than degrading it", async () => {
    // IndexQuery.searchCandidates always rejects — Search wraps this in
    // SearchUnavailable after one retry (see search.ts) and this use case
    // must let that propagate unchanged, never degrade it.
    const failingIndexQuery = fakeIndexQuery({
      searchCandidates: vi.fn(async () => {
        throw new Error("indexQuery down");
      }),
    });
    const search = makeRealSearchWithIndexQuery(failingIndexQuery);
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "abstained", reason: "unused" }));
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer });

    await expect(useCase.execute("what is the roadmap", QUERY_CONTEXT)).rejects.toThrow(SearchUnavailable);
    expect(answerSynthesizer.synthesizeAnswer).not.toHaveBeenCalled();
  });
});

describe("SynthesizeAnswer — adaptive routing lookup pool (plan-workstream-6.md D3)", () => {
  it("still hands the synthesizer `limit` sources when routing classifies the query as lookup", async () => {
    const hits = Array.from({ length: 100 }, (_, i) =>
      candidateHit({ ref: { type: "chunk", id: `c${i}` }, baseScore: 1 - i / 1000 }),
    );
    // Honours the requested pool size like the real index, so a broken lookup path is visible.
    const searchCandidates = vi.fn(async (req: { limit: number }) => hits.slice(0, req.limit));
    const indexQuery = fakeIndexQuery({ searchCandidates });
    const search = new Search({
      embedder: { embed: vi.fn(async () => new Array<number>(384).fill(0.1)), dimensions: 384, model: "fake-embedder-v1" },
      queryRewriter: { hypotheticalAnswer: vi.fn(() => { throw new Error("lookup must not rewrite"); }) },
      indexQuery,
      queryPlanner: new QueryPlanner({
        classify: () => ({ isSymbolLike: false, isQuestionShaped: false, route: "lookup" }),
      }),
      rankingPolicy: new RankingPolicy(),
      adaptiveRouting: true,
      reranker: { scorePairs: vi.fn(() => { throw new Error("no rerank"); }), model: "fake-reranker-v1" },
    });
    const answerSynthesizer = fakeAnswerSynthesizer(async () => ({ status: "abstained", reason: "unused" }));
    const useCase = new SynthesizeAnswer({ search, answerSynthesizer, minScore: 0 });

    await useCase.execute("widget id", QUERY_CONTEXT, { limit: 7 });

    const call = answerSynthesizer.synthesizeAnswer.mock.calls[0]![0] as { sources: unknown[] };
    expect(call.sources).toHaveLength(7);
    // The reduced lookup pool (20), not the standard 50, was requested.
    expect(searchCandidates.mock.calls[0]![0].limit).toBe(20);
  });
});

describe("SynthesizeAnswer — container indexing policy exclusion (fail closed)", () => {
  const SECRET = "FLAGGED-SECRET-TEXT";
  const run = async (hits: CandidateHit[], onOutcome = vi.fn()) => {
    const answerSynthesizer = fakeAnswerSynthesizer(async (req) => ({ status: "answered", answer: "ok", citedKeys: req.sources.map((s) => s.citationKey) }));
    const useCase = new SynthesizeAnswer({ search: makeRealSearch(hits), answerSynthesizer, minSources: 1, minScore: 0, onOutcome });
    return { answerSynthesizer, onOutcome, result: await useCase.execute("q", QUERY_CONTEXT) };
  };

  it("never passes flagged or unknown-stamp sources to the synthesizer or citations", async () => {
    const { answerSynthesizer, result } = await run([
      candidateHit({ ref: { type: "chunk", id: "ok" }, content: "fine text" }),
      candidateHit({ ref: { type: "chunk", id: "flagged" }, content: SECRET, llmEnrichment: false }),
      candidateHit({ ref: { type: "chunk", id: "unknown" }, content: SECRET, llmEnrichment: undefined }),
    ]);
    expect(JSON.stringify(answerSynthesizer.synthesizeAnswer.mock.calls)).not.toContain(SECRET);
    expect(result).toMatchObject({ status: "answered" });
    expect(result.status === "answered" && result.citations.map((c) => c.citationKey)).toEqual(["chunk:ok"]);
  });

  it("returns abstained/restricted_sources, counts excluded_by_policy and makes zero model calls when nothing is allowed", async () => {
    const { answerSynthesizer, onOutcome, result } = await run([
      candidateHit({ ref: { type: "chunk", id: "a" }, content: SECRET, llmEnrichment: false }),
      candidateHit({ ref: { type: "chunk", id: "b" }, content: SECRET, llmEnrichment: undefined }),
    ]);
    expect(result).toEqual({ status: "abstained", reason: "restricted_sources" });
    expect(answerSynthesizer.synthesizeAnswer).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith("excluded_by_policy");
  });
});
