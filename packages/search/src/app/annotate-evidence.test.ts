// Evidence annotator and its wiring in Search (plan-rag-gaps-2026-12.md Phase 4c): INV-E1 (absent unless expose), E3, E4 (never
// final_score), E5 (first page only), E6 (never changes results), O1 (degrade, count, one warn), X3 (mode off = pre-change).
import type { CandidateHit, FactContext, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { assessEvidence, isInWindow } from "./annotate-evidence.js";
import { Search, type SearchDeps } from "./search.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-06-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };
const fc = (over: Partial<FactContext> = {}): FactContext => ({
  scopes: ["project:a"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [], ...over,
});
const hit = (id: string, baseScore: number, factContext: FactContext | null = fc()): CandidateHit => ({
  ref: { type: "chunk", id }, content: id, baseScore, summary: null, matchedExcerpt: null, factContext, conflictFlag: null,
});

function makeSearch(hits: CandidateHit[], extra: Partial<SearchDeps> = {}): Search {
  return new Search({
    embedder: { embed: vi.fn(async () => new Array(384).fill(0.1)), dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: vi.fn(async () => "x") } as never,
    indexQuery: { searchCandidates: vi.fn(async () => hits), relatedEntitiesFor: vi.fn(async () => ({})) } as unknown as IndexQuery,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: vi.fn(), model: "fake" } as never,
    ...extra,
  });
}
const expose = { evidenceMode: "expose" as const, evidenceFloor: 0.45 };
const pool = [hit("a", 0.6), hit("b", 0.5), hit("c", 0.3)];

describe("isInWindow / assessEvidence", () => {
  it("applies the fixed window against asOf and treats no-window and recurring facts as in-window", () => {
    expect(isInWindow("2026-06-01T00:00:00Z", null)).toBe(true);
    expect(isInWindow("2026-06-01T00:00:00Z", fc({ effectiveUntil: "2026-05-01T00:00:00Z" }))).toBe(false);
    expect(isInWindow("2026-06-01T00:00:00Z", fc({ effectiveFrom: "2026-07-01T00:00:00Z" }))).toBe(false);
    expect(isInWindow("2026-06-01T00:00:00Z", fc({ effectiveFrom: "2026-07-01T00:00:00Z", effectiveUntil: "2026-08-01T00:00:00Z", recurrence: "annual" }))).toBe(true);
  });
  it("maps the pool to classifier input", () => {
    expect(assessEvidence({ includeHistory: false, candidates: pool, asOf: CTX.asOf, retrieval: "dense", floor: 0.45, inScopeCount: undefined }).level).toBe("sufficient");
  });
});

describe("history queries (round 2: includeExpired / includePastExpired widen the window)", () => {
  const expired = [hit("x", 0.6, fc({ effectiveUntil: "2026-02-01T00:00:00Z" })), hit("y", 0.5, fc({ effectiveUntil: "2026-03-01T00:00:00Z" }))];
  const args = { candidates: expired, asOf: CTX.asOf, retrieval: "dense" as const, floor: 0.45, inScopeCount: undefined };
  it("counts expired hits as in-window when history was asked for, and not by default", () => {
    expect(assessEvidence({ ...args, includeHistory: false }).level).toBe("none");
    expect(assessEvidence({ ...args, includeHistory: true }).level).toBe("sufficient");
  });
  it("Search passes include_expired through to the classifier", async () => {
    expect((await makeSearch(expired, expose).execute("q", CTX, {})).evidence?.level).toBe("none");
    expect((await makeSearch(expired, expose).execute("q", { ...CTX, includeExpired: true }, {})).evidence?.level).toBe("sufficient");
  });
});

describe("Search evidence", () => {
  it("exposes level and reasons on page 1 in expose mode", async () => {
    const out = await makeSearch(pool, expose).execute("q", CTX, {});
    expect(out.evidence).toEqual({ level: "sufficient", reasons: [] });
  });

  it("leaves the field absent in off and observe, but observes in observe (INV-E1)", async () => {
    const onEvidence = vi.fn();
    for (const evidenceMode of [undefined, "off", "observe"] as const) {
      const out = await makeSearch(pool, { ...(evidenceMode !== undefined ? { evidenceMode } : {}), evidenceFloor: 0.45, onEvidence }).execute("q", CTX, {});
      expect("evidence" in out).toBe(false);
    }
    expect(onEvidence).toHaveBeenCalledTimes(1);
    expect(onEvidence.mock.calls[0]![0]).toMatchObject({ level: "sufficient", topScore: 0.6 });
  });

  it("runs expose as observe when the floor is unset: no wire field, level unknown (INV-E1)", async () => {
    const onEvidence = vi.fn();
    const out = await makeSearch(pool, { evidenceMode: "expose", onEvidence }).execute("q", CTX, {});
    expect("evidence" in out).toBe(false);
    expect(onEvidence.mock.calls[0]![0]).toMatchObject({ level: "unknown", reasons: ["floor_unset"] });
  });

  it("is none for no results and below the floor", async () => {
    expect((await makeSearch([], expose).execute("q", CTX, {})).evidence).toEqual({ level: "none", reasons: ["no_results"] });
    expect((await makeSearch([hit("a", 0.2)], expose).execute("q", CTX, {})).evidence).toEqual({ level: "none", reasons: ["below_floor"] });
  });

  it("is unknown under hybrid retrieval (INV-E3)", async () => {
    const out = await makeSearch(pool, { ...expose, hybridRetrieval: true }).execute("q", CTX, {});
    expect(out.evidence).toEqual({ level: "unknown", reasons: ["hybrid_retrieval"] });
  });

  it("is unknown when more than one query arm ran (multi-query, INV-E3)", async () => {
    const queryRewriter = { hypotheticalAnswer: vi.fn(async () => ({ answer: "hypothetical", rewrites: ["a paraphrase"] })) } as never;
    const queryPlanner = new QueryPlanner({ classify: () => ({ isSymbolLike: false, isQuestionShaped: false }) });
    const out = await makeSearch(pool, { ...expose, multiQueryRewrites: 1, queryRewriter, queryPlanner }).execute("q", CTX, {});
    expect(out.plan.armWins).toBeDefined();
    expect(out.evidence).toEqual({ level: "unknown", reasons: ["multi_query"] });
  });

  it("does not read final_score: a question-status fact driven to score 0 leaves the level unchanged (INV-E4)", async () => {
    // epistemicWeight is exactly 0 for a question fact on a non-question query.
    const zeroed = [hit("a", 0.6, fc({ epistemicStatus: "question" })), hit("b", 0.3)];
    const out = await makeSearch(zeroed, expose).execute("q", CTX, {});
    expect(out.results[0]!.ref.id).toBe("b");
    expect(out.evidence?.level).toBe("sufficient");
  });

  it("does not count an out-of-window hit as evidence (A15)", async () => {
    const expired = [hit("a", 0.9, fc({ effectiveUntil: "2026-02-01T00:00:00Z" })), hit("b", 0.2)];
    const out = await makeSearch(expired, { ...expose }).execute("q", CTX, {});
    expect(out.evidence).toEqual({ level: "none", reasons: ["below_floor"] });
  });

  it("is computed on page 1 only (INV-E5)", async () => {
    const many = [hit("a", 0.9), hit("b", 0.8), hit("c", 0.7), hit("d", 0.6)];
    const search = makeSearch(many, expose);
    const first = await search.execute("q", CTX, { limit: 2 });
    expect(first.evidence).toBeDefined();
    const second = await search.execute("q", CTX, { limit: 2, cursor: first.nextCursor! });
    expect("evidence" in second).toBe(false);
  });

  it("adds none_in_scope from the scope annotator's page count, only when scopes were sent", async () => {
    const other = [hit("a", 0.6, fc({ scopes: ["project:b"] }))];
    const withScopes = await makeSearch(other, { ...expose, scopeFeaturesEnabled: true }).execute("q", { ...CTX, scopes: ["project:a"] }, {});
    expect(withScopes.evidence).toEqual({ level: "weak", reasons: ["none_in_scope"] });
    const without = await makeSearch(other, { ...expose, scopeFeaturesEnabled: true }).execute("q", CTX, {});
    expect(without.evidence).toEqual({ level: "sufficient", reasons: [] });
  });

  it("changes no result, order, cursor or has_more across the three modes (INV-E6, X3)", async () => {
    const many = [hit("a", 0.9), hit("b", 0.2), hit("c", 0.7), hit("d", 0.6), hit("e", 0.5)];
    const strip = <T extends { evidence?: unknown }>(r: T) => { const { evidence: _e, ...rest } = r; return rest; };
    const runs = [];
    for (const deps of [{}, { evidenceMode: "observe", evidenceFloor: 0.45 }, { evidenceMode: "expose", evidenceFloor: 0.45 }] as Partial<SearchDeps>[]) {
      runs.push(strip(await makeSearch(many, deps).execute("q", CTX, { limit: 2 })));
    }
    expect(JSON.stringify(runs[1])).toBe(JSON.stringify(runs[0]));
    expect(JSON.stringify(runs[2])).toBe(JSON.stringify(runs[0]));
  });

  it("succeeds with the field absent, counts once and warns once when the evidence input throws (INV-O1)", async () => {
    // The window read fails only after ranking: the related-entities stage (between rank and annotate) arms it.
    let armed = false;
    const window = new Proxy(fc(), {
      get(target, prop, receiver) {
        if (armed && prop === "effectiveFrom") throw new Error("window source down");
        return Reflect.get(target, prop, receiver);
      },
    });
    const indexQuery = {
      searchCandidates: vi.fn(async () => [hit("a", 0.6, window)]),
      relatedEntitiesFor: vi.fn(async () => {
        armed = true;
        return {};
      }),
    } as unknown as IndexQuery;
    const onAnnotationDegraded = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = await makeSearch([], { ...expose, indexQuery, onAnnotationDegraded }).execute("q", CTX, { includeRelated: true });
    armed = false;
    expect(out.results).toHaveLength(1);
    expect("evidence" in out).toBe(false);
    expect(onAnnotationDegraded.mock.calls).toEqual([["evidence"]]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("does not fail when the evidence callback itself throws", async () => {
    const out = await makeSearch(pool, { ...expose, onEvidence: () => { throw new Error("counter down"); } }).execute("q", CTX, {});
    expect(out.evidence).toBeDefined();
  });
});
