// Conventions profile pointers (docs/plans/plan-codebase-conventions.md Phase 5, R23) against a faked
// ProfilePointerLookupPort (rule-testing rule 4). Search results must be identical with or without the pointer path.
import type { CandidateHit, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { lookupProfilePointers, type ProfilePointerLookupPort } from "./profile-pointers.js";
import { Search, type SearchDeps } from "./search.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-07-24T00:00:00Z", accessLevel: "internal", includeSuperseded: false };
const VECTOR = new Array(384).fill(0.1);
const PROFILE = "99999999-9999-9999-9999-999999999999";

const hit = (type: CandidateHit["ref"]["type"], id: string, baseScore: number): CandidateHit =>
  ({
    ref: { type, id },
    content: id,
    baseScore,
    summary: null,
    matchedExcerpt: null,
    conflictFlag: null,
    factContext: {
      scopes: ["global"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null, recurrence: null,
      epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
    },
  }) as unknown as CandidateHit;

function makeSearch(hits: CandidateHit[], pointers?: ProfilePointerLookupPort, extra: Partial<SearchDeps> = {}) {
  return new Search({
    embedder: { embed: async () => VECTOR, dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: async () => ({ answer: "a" }) },
    indexQuery: { searchCandidates: async () => hits, relatedEntitiesFor: async () => ({}) } as unknown as IndexQuery,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: async () => [], model: "fake" },
    ...(pointers ? { conventionsPointers: pointers } : {}),
    ...extra,
  });
}

const HITS = [hit("chunk", "c1", 0.9), hit("proposition", "p1", 0.8), hit("summary", "s1", 0.7)];

describe("Search profile pointers", () => {
  it("returns a pointer for code hits whose container has a profile, none for summary hits, and asks only about code refs", async () => {
    const lookup = vi.fn(async () => [{ ref: { type: "chunk", id: "c1" }, profileDocumentId: PROFILE }]);
    const result = await makeSearch(HITS, { lookup }).execute("q", CTX);
    expect(result.profilePointers).toEqual({ "chunk:c1": PROFILE });
    expect(lookup).toHaveBeenCalledWith({
      tenantId: CTX.tenantId,
      accessLevel: "internal",
      refs: [{ type: "chunk", id: "c1" }, { type: "proposition", id: "p1" }],
    });
  });

  it("omits profilePointers when no hit has a profile", async () => {
    const result = await makeSearch(HITS, { lookup: async () => [] }).execute("q", CTX);
    expect(result.profilePointers).toBeUndefined();
  });

  it("makes no lookup when the feature is not wired", async () => {
    const result = await makeSearch(HITS).execute("q", CTX);
    expect(result.profilePointers).toBeUndefined();
  });

  it("makes no lookup when the page holds only summary hits", async () => {
    const lookup = vi.fn(async () => []);
    await makeSearch([hit("summary", "s1", 0.7)], { lookup }).execute("q", CTX);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("returns the same results, without a pointer, when the lookup throws, and reports the failure", async () => {
    const baseline = await makeSearch(HITS).execute("q", CTX);
    const onFailure = vi.fn();
    const result = await makeSearch(HITS, { lookup: async () => { throw new Error("db down"); } }, { onConventionsPointerFailure: onFailure }).execute("q", CTX);
    expect(result.results).toEqual(baseline.results);
    expect(result.profilePointers).toBeUndefined();
    expect(onFailure).toHaveBeenCalledWith("error", expect.any(Error));
  });

  it("degrades a slow lookup to no pointer within its timeout and reports a timeout", async () => {
    const onFailure = vi.fn();
    const never = { lookup: () => new Promise<never>(() => {}) };
    const result = await makeSearch(HITS, never, { conventionsPointerTimeoutMs: 20, onConventionsPointerFailure: onFailure }).execute("q", CTX);
    expect(result.results).toHaveLength(3);
    expect(result.profilePointers).toBeUndefined();
    expect(onFailure).toHaveBeenCalledWith("timeout", expect.any(Error));
  });

  it("survives a throwing failure callback", async () => {
    const result = await makeSearch(HITS, { lookup: async () => { throw new Error("x"); } }, { onConventionsPointerFailure: () => { throw new Error("telemetry"); } }).execute("q", CTX);
    expect(result.results).toHaveLength(3);
  });
});

describe("lookupProfilePointers", () => {
  it("passes the caller's tenant and access level through untouched", async () => {
    const lookup = vi.fn(async () => []);
    await lookupProfilePointers({ lookup }, "t1", "confidential", [{ type: "chunk", id: "c" }]);
    expect(lookup).toHaveBeenCalledWith({ tenantId: "t1", accessLevel: "confidential", refs: [{ type: "chunk", id: "c" }] });
  });
});
