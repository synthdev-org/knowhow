// Scope annotator + its wiring in Search (plan-rag-gaps-2026-12.md Phase 1): INV-S1 (absent without scopes), S2 (order
// and results untouched), O1 (degrade, count, one warn), X3 (switch off = pre-change). IndexQuery faked at the port.
import type { CandidateHit, FactContext, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { annotateScope } from "./annotate-scope.js";
import { Search } from "./search.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };
const fc = (scopes: string[]): FactContext => ({
  scopes, assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
});
const hit = (id: string, baseScore: number, scopes: string[] | FactContext): CandidateHit => ({
  ref: { type: "chunk", id }, content: id, baseScore, summary: null, matchedExcerpt: null,
  factContext: Array.isArray(scopes) ? fc(scopes) : scopes, conflictFlag: null,
});
const scored = (id: string, scopes: string[] | null) => ({
  ref: { type: "chunk", id }, content: id, score: 1, factContext: scopes === null ? null : fc(scopes), summary: null, matchedExcerpt: null, conflictFlag: null,
});

function makeSearch(hits: CandidateHit[], extra: Partial<ConstructorParameters<typeof Search>[0]> = {}, indexQuery: Partial<IndexQuery> = {}): Search {
  return new Search({
    embedder: { embed: vi.fn(async () => new Array(384).fill(0.1)), dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: vi.fn(async () => "x") } as never,
    indexQuery: { searchCandidates: vi.fn(async () => hits), relatedEntitiesFor: vi.fn(async () => ({})), ...indexQuery } as unknown as IndexQuery,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: vi.fn(), model: "fake" } as never,
    ...extra,
  });
}

describe("annotateScope (pure)", () => {
  it("is undefined without caller scopes, so the page is left untouched", () => {
    expect(annotateScope([scored("a", ["project:a"])], undefined)).toBeUndefined();
    expect(annotateScope([scored("a", ["project:a"])], [])).toBeUndefined();
  });

  it("annotates every hit, keeps order, and counts the non-other hits (a hit with no fact context, such as a summary, is `other`; an empty tag list is `global`)", () => {
    const out = annotateScope([scored("a", ["project:a"]), scored("b", ["project:b"]), scored("c", null)], ["project:a"])!;
    expect(out.results.map((r) => [r.ref.id, r.scopeMatch])).toEqual([["a", "project"], ["b", "other"], ["c", "other"]]);
    expect(out.inScopeCount).toBe(1);
    expect(out.outcome).toBe("mixed");
  });

  it("keeps an untagged hit that has a fact context as global (INV-S3)", () => {
    expect(annotateScope([scored("a", [])], ["project:a"])!.results[0]!.scopeMatch).toBe("global");
  });

  it("does not let summaries mask none_in_scope", () => {
    const out = annotateScope([scored("a", ["project:b"]), scored("s", null)], ["project:a"])!;
    expect(out.inScopeCount).toBe(0);
    expect(out.outcome).toBe("none_in_scope");
  });

  it("reports all_in_scope, none_in_scope and no outcome for an empty page", () => {
    expect(annotateScope([scored("a", ["project:a"])], ["project:a"])!.outcome).toBe("all_in_scope");
    expect(annotateScope([scored("a", ["project:b"])], ["project:a"])!.outcome).toBe("none_in_scope");
    const empty = annotateScope([], ["project:a"])!;
    expect(empty.inScopeCount).toBe(0);
    expect(empty.outcome).toBeUndefined();
  });
});

describe("Search scope annotation", () => {
  const hits = [hit("a", 0.9, ["project:b"]), hit("b", 0.8, ["project:a"]), hit("c", 0.7, ["global"])];

  it("returns inScopeCount 0 and every hit other for a corpus holding only the other project (acceptance)", async () => {
    const onScopeAnnotation = vi.fn();
    const out = await makeSearch([hit("a", 0.9, ["project:b"])], { scopeFeaturesEnabled: true, onScopeAnnotation }).execute("q", { ...CTX, scopes: ["project:a"] }, {});
    expect(out.inScopeCount).toBe(0);
    expect(out.results.map((r) => r.scopeMatch)).toEqual(["other"]);
    expect(onScopeAnnotation).toHaveBeenCalledWith("none_in_scope");
  });

  it("adds no key and no count when no scopes were sent (INV-S1)", async () => {
    const out = await makeSearch(hits, { scopeFeaturesEnabled: true }).execute("q", CTX, {});
    expect("inScopeCount" in out).toBe(false);
    expect(out.results.every((r) => !("scopeMatch" in r))).toBe(true);
  });

  it("changes neither order nor scores nor cursor versus the switch off (INV-S2, X3)", async () => {
    const ctx = { ...CTX, scopes: ["project:a"] };
    const on = await makeSearch(hits, { scopeFeaturesEnabled: true }).execute("q", ctx, { limit: 2 });
    const off = await makeSearch(hits, { scopeFeaturesEnabled: false }).execute("q", ctx, { limit: 2 });
    const strip = <T extends { scopeMatch?: unknown }>(r: T) => { const { scopeMatch: _s, ...rest } = r; return rest; };
    expect(on.results.map(strip)).toEqual(off.results);
    expect(on.nextCursor).toBe(off.nextCursor);
    expect("inScopeCount" in off).toBe(false);
    expect(off.results.every((r) => !("scopeMatch" in r))).toBe(true);
  });

  it("counts over the returned page only (Q4)", async () => {
    const out = await makeSearch(hits, { scopeFeaturesEnabled: true }).execute("q", { ...CTX, scopes: ["project:a"] }, { limit: 1 });
    // Ranked: project:a (1.0) first, so the single-hit page is in scope although the pool holds an `other` hit.
    expect(out.results).toHaveLength(1);
    expect(out.inScopeCount).toBe(1);
  });
});

describe("annotator degradation (INV-O1)", () => {
  // The fact context throws on `scopes` only once the fake relatedEntitiesFor port has run, which is after ranking.
  function armedHit(id: string, baseScore: number) {
    const state = { armed: false };
    const inner = fc(["project:a"]);
    const proxy = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "scopes" && state.armed) throw new Error("scope source down");
        return Reflect.get(target, prop, receiver);
      },
    });
    return { candidate: hit(id, baseScore, proxy), state };
  }

  it("succeeds with the annotation absent, counts it once and warns once", async () => {
    const { candidate, state } = armedHit("a", 0.9);
    const onAnnotationDegraded = vi.fn();
    const onScopeAnnotation = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const search = makeSearch([candidate], { scopeFeaturesEnabled: true, onAnnotationDegraded, onScopeAnnotation }, {
      relatedEntitiesFor: vi.fn(async () => { state.armed = true; return {}; }),
    });
    const out = await search.execute("q", { ...CTX, scopes: ["project:a"] }, { includeRelated: true });
    expect(out.results).toHaveLength(1);
    expect("scopeMatch" in out.results[0]!).toBe(false);
    expect("inScopeCount" in out).toBe(false);
    expect(onAnnotationDegraded).toHaveBeenCalledTimes(1);
    expect(onAnnotationDegraded).toHaveBeenCalledWith("scope");
    expect(onScopeAnnotation).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("does not count or fail when the metrics callback itself throws", async () => {
    const out = await makeSearch([hit("a", 0.9, ["project:a"])], {
      scopeFeaturesEnabled: true,
      onScopeAnnotation: () => { throw new Error("meter down"); },
    }).execute("q", { ...CTX, scopes: ["project:a"] }, {});
    expect(out.inScopeCount).toBe(1);
  });
});
