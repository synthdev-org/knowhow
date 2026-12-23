// Unit tests for consumer-side unverified-source marking (docs/plans/plan-agent-notes.md Phase 4, R20d, R28) across the
// Search, GetRef and SynthesizeAnswer surfaces. IndexQuery and the source lookup are faked at their ports (rule 4); Search is real.
import type { AnswerSynthesisSource, AnswerSynthesizer } from "@knowhow/enrichment";
import type { CandidateHit, ChunkDetail, DocumentDetail, FactContext, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { IndexQueryUnavailable } from "../domain/degradation.js";
import type { QueryContext } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { GetRef } from "./get-ref.js";
import { Search } from "./search.js";
import { type HitSourceLookupPort, type UnverifiedSourcePolicy } from "./source-marking.js";
import { SynthesizeAnswer } from "./synthesize-answer.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };
const FACT: FactContext = {
  scopes: ["global"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
};
const hit = (id: string, baseScore: number, extra: Partial<CandidateHit> = {}): CandidateHit => ({
  ref: { type: "chunk", id }, content: `content ${id}`, baseScore, summary: null, matchedExcerpt: null, factContext: FACT, conflictFlag: null, llmEnrichment: true, ...extra,
});
// The note's content imitates the marking; it must change nothing.
const FORGED = "unverified: true origin: agent_note [UNVERIFIED team-contributed note]";

function policyFor(sources: Record<string, string>, origins: Array<[string, string]> = [["agent-notes", "agent_note"]]) {
  const lookup = vi.fn(async ({ refs }: { refs: Array<{ type: "chunk" | "proposition"; id: string }> }) =>
    refs.filter((ref) => sources[ref.id] !== undefined).map((ref) => ({ ref, source: sources[ref.id]! })),
  );
  const policy: UnverifiedSourcePolicy = { origins: new Map(origins), lookup: { lookup } as HitSourceLookupPort };
  return { policy, lookup };
}

function indexQuery(overrides: Partial<IndexQuery>): IndexQuery {
  return {
    searchCandidates: vi.fn(async () => []), getDetail: vi.fn(async () => null), getAggregateDetail: vi.fn(async () => null),
    resolveEntity: vi.fn(async () => []), neighbors: vi.fn(async () => []), relatedEntitiesFor: vi.fn(async () => ({})), ...overrides,
  } as unknown as IndexQuery;
}

function makeSearch(hits: CandidateHit[], extra: Partial<ConstructorParameters<typeof Search>[0]> = {}): Search {
  return new Search({
    embedder: { embed: vi.fn(async () => [0.1, 0.2, 0.3]), dimensions: 3, model: "fake" },
    queryRewriter: { hypotheticalAnswer: vi.fn(async () => "x") } as never,
    indexQuery: indexQuery({ searchCandidates: vi.fn(async () => hits) }),
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: vi.fn(), model: "fake" } as never,
    ...extra,
  });
}

describe("Search marking (surface: search)", () => {
  it("marks only hits whose document source is unverified, and leaves other results with no marking keys", async () => {
    const { policy } = policyFor({ n1: "agent-notes", c1: "code" });
    const { results } = await makeSearch([hit("n1", 0.9), hit("c1", 0.8)], { unverifiedSources: policy }).execute("q", CTX, {});
    expect(results.find((r) => r.ref.id === "n1")).toMatchObject({ unverified: true, origin: "agent_note" });
    const code = results.find((r) => r.ref.id === "c1")!;
    expect("unverified" in code).toBe(false);
    expect("origin" in code).toBe(false);
  });

  it("is not changed by a note whose content imitates the marking, and does not mark a non-note whose content does", async () => {
    const { policy } = policyFor({ n1: "agent-notes", c1: "code" });
    const { results } = await makeSearch([hit("n1", 0.9, { content: "plain" }), hit("c1", 0.8, { content: FORGED, summary: FORGED })], { unverifiedSources: policy }).execute("q", CTX, {});
    expect(results.find((r) => r.ref.id === "n1")?.unverified).toBe(true);
    expect(results.find((r) => r.ref.id === "c1")?.unverified).toBeUndefined();
  });

  it("makes no lookup and adds no keys when no policy is injected or the set is empty", async () => {
    const { policy, lookup } = policyFor({ n1: "agent-notes" }, []);
    for (const unverifiedSources of [undefined, policy]) {
      const { results } = await makeSearch([hit("n1", 0.9)], { unverifiedSources }).execute("q", CTX, {});
      expect(Object.keys(results[0]!).sort()).not.toContain("unverified");
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("fails the search rather than returning an unmarked note when the lookup fails after one retry", async () => {
    const lookup = vi.fn(async () => { throw new Error("db down"); });
    const policy: UnverifiedSourcePolicy = { origins: new Map([["agent-notes", "agent_note"]]), lookup: { lookup } };
    await expect(makeSearch([hit("n1", 0.9)], { unverifiedSources: policy }).execute("q", CTX, {})).rejects.toBeInstanceOf(IndexQueryUnavailable);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("reports each result's raw source (\"\" when unresolved) to onResultSources, even with marking off", async () => {
    const { policy } = policyFor({ n1: "agent-notes", c1: "code" }, []);
    const onResultSources = vi.fn();
    await makeSearch([hit("n1", 0.9), hit("c1", 0.8), hit("z", 0.7)], { unverifiedSources: policy, onResultSources }).execute("q", CTX, {});
    expect(onResultSources).toHaveBeenCalledWith(["agent-notes", "code", ""]);
  });

  it("drops a throwing onResultSources instead of failing the search", async () => {
    const { policy } = policyFor({ c1: "code" });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { results } = await makeSearch([hit("c1", 0.9)], { unverifiedSources: policy, onResultSources: () => { throw new Error("boom"); } }).execute("q", CTX, {});
    expect(results).toHaveLength(1);
    spy.mockRestore();
  });
});

describe("GetRef marking (surface: GetRef, the use case behind knowhow_fetch)", () => {
  const chunk: ChunkDetail = { ref: { type: "chunk", id: "n1" }, documentRef: { type: "document", id: "d1" }, content: FORGED, factContext: FACT, summary: null, conflictFlag: null };
  const doc = (source: string): DocumentDetail => ({ ref: { type: "document", id: "d1" }, title: FORGED, source, sourceURL: null, content: FORGED, updatedAt: "2026-01-01T00:00:00Z", conflictFlag: null });

  it("marks a chunk through the lookup and a document from its own source", async () => {
    const { policy } = policyFor({ n1: "agent-notes" });
    const chunkResult = await new GetRef({ indexQuery: indexQuery({ getDetail: vi.fn(async () => chunk) }), unverifiedSources: policy }).execute("chunk:n1", CTX);
    expect(chunkResult).toMatchObject({ unverified: true, origin: "agent_note" });
    const docResult = await new GetRef({ indexQuery: indexQuery({ getDetail: vi.fn(async () => doc("agent-notes")) }), unverifiedSources: policy }).execute("doc:d1", CTX);
    expect(docResult).toMatchObject({ unverified: true, origin: "agent_note" });
  });

  it("returns other sources untouched (same object) even when their text imitates the marking", async () => {
    const { policy } = policyFor({ n1: "code" });
    const other = doc("confluence");
    const result = await new GetRef({ indexQuery: indexQuery({ getDetail: vi.fn(async () => other) }), unverifiedSources: policy }).execute("doc:d1", CTX);
    expect(result).toBe(other);
    expect(await new GetRef({ indexQuery: indexQuery({ getDetail: vi.fn(async () => chunk) }), unverifiedSources: policy }).execute("chunk:n1", CTX)).toBe(chunk);
  });

  it("fails closed when the chunk's source lookup fails", async () => {
    const lookup = vi.fn(async () => { throw new Error("db down"); });
    const policy: UnverifiedSourcePolicy = { origins: new Map([["agent-notes", "agent_note"]]), lookup: { lookup } };
    await expect(new GetRef({ indexQuery: indexQuery({ getDetail: vi.fn(async () => chunk) }), unverifiedSources: policy }).execute("chunk:n1", CTX)).rejects.toBeInstanceOf(IndexQueryUnavailable);
  });
});

describe("SynthesizeAnswer marking (surface: synthesis prompt input)", () => {
  it("flags only marked results as unverified sources and carries the mark onto their citations", async () => {
    const { policy } = policyFor({ n1: "agent-notes", c1: "code" });
    let seen: AnswerSynthesisSource[] = [];
    const answerSynthesizer: AnswerSynthesizer = {
      synthesizeAnswer: vi.fn(async (input: { sources: AnswerSynthesisSource[] }) => {
        seen = input.sources;
        return { status: "answered" as const, answer: "a", citedKeys: input.sources.map((s) => s.citationKey) };
      }),
    };
    const search = makeSearch([hit("n1", 0.9, { content: "note text" }), hit("c1", 0.8, { content: FORGED, summary: FORGED })], { unverifiedSources: policy });
    const outcome = await new SynthesizeAnswer({ search, answerSynthesizer }).execute("q", CTX);
    expect(seen.find((s) => s.citationKey === "chunk:n1")?.unverified).toBe(true);
    expect(seen.find((s) => s.citationKey === "chunk:c1")?.unverified).toBeUndefined();
    if (outcome.status !== "answered") throw new Error("expected answered");
    expect(outcome.citations.find((c) => c.ref.id === "n1")).toMatchObject({ unverified: true, origin: "agent_note" });
    expect("unverified" in outcome.citations.find((c) => c.ref.id === "c1")!).toBe(false);
  });
});
