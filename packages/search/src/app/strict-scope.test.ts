// Opt-in strict scope_mode (plan-rag-gaps-2026-12.md Phase 2): INV-S5 (pre-LIMIT filter, paging, has_more), S6 (cursor binds
// the filter), S11 (fails closed), X2/X3 (counters, switch off), plus the IndexQuery strict-scope conformance check.
// IndexQuery is faked at the port; the reference adapter below applies the SAME qualifying rule the SQL implements.
import { createHash } from "node:crypto";

import { qualifiesForStrictScope, type CandidateHit, type FactContext, type IndexQuery, type SearchCandidatesRequest } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import { computeFilterHash, InvalidCursorError } from "../domain/cursor.js";
import { type HardFilterContext, type QueryContext, STRICT_SCOPE_MAX_ENTRIES, STRICT_SCOPE_MAX_LENGTH } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { StrictScopeError } from "./errors.js";
import { Search, type SearchDeps } from "./search.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false };
const STRICT: QueryContext = { ...CTX, scopes: ["project:a"], scopeMode: "strict" };
const fc = (scopes: string[]): FactContext => ({
  scopes, assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
});
const hit = (id: string, baseScore: number, scopes: string[]): CandidateHit => ({
  ref: { type: "chunk", id }, content: id, baseScore, summary: null, matchedExcerpt: null, factContext: fc(scopes), conflictFlag: null,
});

/** A conforming in-memory IndexQuery: strict mode filters BEFORE the limit, exactly like the SQL predicate. */
function referenceIndexQuery(corpus: CandidateHit[], seen: SearchCandidatesRequest[] = []): IndexQuery {
  return {
    searchCandidates: async (req: SearchCandidatesRequest) => {
      seen.push(req);
      if (req.scopeMode === "strict" && (req.scopes === undefined || req.scopes.length === 0)) throw new Error("strict requires scopes");
      return corpus
        .filter((h) => req.scopeMode !== "strict" || qualifiesForStrictScope(h.factContext?.scopes ?? null, req.scopes ?? []))
        .sort((a, b) => b.baseScore - a.baseScore || (a.ref.id < b.ref.id ? -1 : 1))
        .slice(0, req.limit);
    },
    relatedEntitiesFor: async () => ({}),
  } as unknown as IndexQuery;
}

function makeSearch(indexQuery: IndexQuery, extra: Partial<SearchDeps> = {}): Search {
  return new Search({
    embedder: { embed: vi.fn(async () => new Array(384).fill(0.1)), dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: vi.fn(async () => "x") } as never,
    indexQuery,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: vi.fn(), model: "fake" } as never,
    scopeFeaturesEnabled: true,
    ...extra,
  });
}

const hardContext = (extra: Partial<HardFilterContext> = {}): HardFilterContext => ({
  tenantId: CTX.tenantId, accessLevel: "internal", asOf: CTX.asOf, includeSuperseded: false, includeExpired: false, includePastExpired: false, ...extra,
});

describe("computeFilterHash with strictScopes (INV-S6)", () => {
  it("is byte-identical to the pre-change hash when not strict", () => {
    const legacy = createHash("sha256")
      .update(JSON.stringify({ accessLevel: "internal", asOf: CTX.asOf, includeExpired: false, includeSuperseded: false, tenantId: CTX.tenantId }), "utf8")
      .digest("hex");
    expect(computeFilterHash(hardContext())).toBe(legacy);
  });

  it("differs by scope set, ignores order and duplicates, and differs from non-strict", () => {
    const a = computeFilterHash(hardContext({ strictScopes: ["project:a"] }));
    expect(a).not.toBe(computeFilterHash(hardContext()));
    expect(a).not.toBe(computeFilterHash(hardContext({ strictScopes: ["project:b"] })));
    expect(computeFilterHash(hardContext({ strictScopes: ["project:b", "project:a", "project:a"] }))).toBe(computeFilterHash(hardContext({ strictScopes: ["project:a", "project:b"] })));
  });

  it("bounds its input: 20 entries of 100 characters hash, 21 entries or a 101-character entry throw", () => {
    const ok = Array.from({ length: STRICT_SCOPE_MAX_ENTRIES }, (_, i) => `${i}`.padEnd(STRICT_SCOPE_MAX_LENGTH, "x"));
    expect(() => computeFilterHash(hardContext({ strictScopes: ok }))).not.toThrow();
    expect(() => computeFilterHash(hardContext({ strictScopes: [...ok, "extra"] }))).toThrow(RangeError);
    expect(() => computeFilterHash(hardContext({ strictScopes: ["x".repeat(STRICT_SCOPE_MAX_LENGTH + 1)] }))).toThrow(RangeError);
  });
});

describe("Search strict scope_mode", () => {
  const corpus = [
    ...Array.from({ length: 12 }, (_, i) => hit(`other-${String(i).padStart(2, "0")}`, 0.99 - i * 0.001, ["project:b"])),
    ...Array.from({ length: 4 }, (_, i) => hit(`mine-${i}`, 0.5 - i * 0.01, i % 2 === 0 ? ["project:a"] : ["global"])),
  ];

  it("passes the effective scopes and the mode to every candidate request, sorted and de-duplicated", async () => {
    const seen: SearchCandidatesRequest[] = [];
    await makeSearch(referenceIndexQuery(corpus, seen)).execute("q", { ...STRICT, scopes: ["project:b", "project:a", "project:a"] }, { limit: 3 });
    expect(seen.length).toBeGreaterThan(0);
    for (const req of seen) {
      expect(req.scopeMode).toBe("strict");
      expect(req.scopes).toEqual(["project:a", "project:b"]);
    }
  });

  it("sends neither field for a non-strict request, even with scopes (ranking only)", async () => {
    const seen: SearchCandidatesRequest[] = [];
    await makeSearch(referenceIndexQuery(corpus, seen)).execute("q", { ...CTX, scopes: ["project:a"] }, {});
    expect("scopes" in seen[0]!).toBe(false);
    expect("scopeMode" in seen[0]!).toBe(false);
  });

  it("returns no other hit and pages to exactly the qualifying set when the overfetch pool (4) is smaller than the higher-scoring other-project block (12) (INV-S5)", async () => {
    const search = makeSearch(referenceIndexQuery(corpus), { overfetchFactor: 2, overfetchFloor: 4, overfetchCap: 4 });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const out = await search.execute("q", STRICT, { limit: 2, cursor });
      ids.push(...out.results.map((r) => r.ref.id));
      expect(out.results.every((r) => r.scopeMatch !== "other")).toBe(true);
      cursor = out.nextCursor;
      if (cursor === undefined) break;
    }
    expect(ids.sort()).toEqual(["mine-0", "mine-1", "mine-2", "mine-3"]);
  });

  it("fails closed with the switch off: StrictScopeError, no retrieval, a counter (INV-S11, X3)", async () => {
    const seen: SearchCandidatesRequest[] = [];
    const onStrictScope = vi.fn();
    const search = makeSearch(referenceIndexQuery(corpus, seen), { scopeFeaturesEnabled: false, onStrictScope });
    await expect(search.execute("q", STRICT, {})).rejects.toMatchObject({ name: "StrictScopeError", reason: "flag_off", message: expect.stringContaining("SEARCH_SCOPE_FEATURES_ENABLED") });
    expect(seen).toHaveLength(0);
    expect(onStrictScope).toHaveBeenCalledWith("rejected_flag_off");
  });

  it("an undefined switch is off, not on (fail closed)", async () => {
    await expect(makeSearch(referenceIndexQuery(corpus), { scopeFeaturesEnabled: undefined }).execute("q", STRICT, {})).rejects.toBeInstanceOf(StrictScopeError);
  });

  it("fails closed on empty, absent or oversized scopes and counts the empty case (INV-S11)", async () => {
    const onStrictScopeEmpty = vi.fn();
    const search = makeSearch(referenceIndexQuery(corpus), { onStrictScopeEmpty });
    for (const scopes of [[], undefined]) {
      await expect(search.execute("q", { ...STRICT, scopes }, {})).rejects.toMatchObject({ reason: "empty" });
    }
    expect(onStrictScopeEmpty).toHaveBeenCalledTimes(2);
    await expect(search.execute("q", { ...STRICT, scopes: Array.from({ length: 21 }, (_, i) => `project:${i}`) }, {})).rejects.toMatchObject({ reason: "invalid" });
    await expect(search.execute("q", { ...STRICT, scopes: ["x".repeat(101)] }, {})).rejects.toMatchObject({ reason: "invalid" });
  });

  it("counts an applied strict request, and a throwing counter never fails the search", async () => {
    const onStrictScope = vi.fn(() => { throw new Error("metrics down"); });
    await expect(makeSearch(referenceIndexQuery(corpus), { onStrictScope }).execute("q", STRICT, {})).resolves.toBeDefined();
    expect(onStrictScope).toHaveBeenCalledWith("applied");
  });

  it("counts an invalid strict set as rejected_invalid", async () => {
    const onStrictScope = vi.fn();
    await expect(makeSearch(referenceIndexQuery(corpus), { onStrictScope }).execute("q", { ...STRICT, scopes: ["x".repeat(101)] }, {})).rejects.toMatchObject({ reason: "invalid" });
    expect(onStrictScope).toHaveBeenCalledWith("rejected_invalid");
  });

  it("counts a first-page strict request that retrieved nothing, but not a non-empty one or a non-strict one", async () => {
    const onStrictScopeEmptyResult = vi.fn();
    await makeSearch(referenceIndexQuery([]), { onStrictScopeEmptyResult }).execute("q", STRICT, {});
    expect(onStrictScopeEmptyResult).toHaveBeenCalledTimes(1);
    const search = makeSearch(referenceIndexQuery(corpus), { onStrictScopeEmptyResult });
    await search.execute("q", STRICT, {});
    await makeSearch(referenceIndexQuery([]), { onStrictScopeEmptyResult }).execute("q", { ...CTX, scopes: ["project:a"] }, {});
    expect(onStrictScopeEmptyResult).toHaveBeenCalledTimes(1);
  });

  it("a throwing empty-result counter never fails the search", async () => {
    const onStrictScopeEmptyResult = vi.fn(() => { throw new Error("metrics down"); });
    await expect(makeSearch(referenceIndexQuery([]), { onStrictScopeEmptyResult }).execute("q", STRICT, {})).resolves.toMatchObject({ results: [] });
    expect(onStrictScopeEmptyResult).toHaveBeenCalledTimes(1);
  });

  it("does not count applied when the cursor is invalid or retrieval fails", async () => {
    const onStrictScope = vi.fn();
    await expect(makeSearch(referenceIndexQuery(corpus), { onStrictScope }).execute("q", STRICT, { cursor: "garbage" })).rejects.toBeInstanceOf(InvalidCursorError);
    const failing = { searchCandidates: async () => { throw new Error("db down"); }, relatedEntitiesFor: async () => ({}) } as never;
    await expect(makeSearch(failing, { onStrictScope }).execute("q", STRICT, {})).rejects.toBeDefined();
    expect(onStrictScope).not.toHaveBeenCalledWith("applied");
  });

  it("a StrictScopeError is not counted as a failed query in activity", async () => {
    const record = vi.fn();
    await expect(makeSearch(referenceIndexQuery(corpus), { scopeFeaturesEnabled: false, queryActivity: { record } as never }).execute("q", STRICT, {})).rejects.toBeDefined();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ failed: false }));
  });
});

describe("cursor binding (INV-S6)", () => {
  const corpus = Array.from({ length: 6 }, (_, i) => hit(`mine-${i}`, 0.9 - i * 0.01, ["project:a"]));
  const search = () => makeSearch(referenceIndexQuery(corpus));

  it("accepts a strict cursor under the same scope set, in any order", async () => {
    const first = await search().execute("q", STRICT, { limit: 2 });
    expect(first.nextCursor).toBeDefined();
    await expect(search().execute("q", { ...STRICT, scopes: ["project:a"] }, { limit: 2, cursor: first.nextCursor })).resolves.toBeDefined();
  });

  it("rejects it under another scope set, under non-strict, and after the payload is edited", async () => {
    const first = await search().execute("q", STRICT, { limit: 2 });
    const cursor = first.nextCursor!;
    await expect(search().execute("q", { ...STRICT, scopes: ["project:b"] }, { limit: 2, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(search().execute("q", { ...CTX, scopes: ["project:a"] }, { limit: 2, cursor })).rejects.toBeInstanceOf(InvalidCursorError);
    const raw = Buffer.from(cursor, "base64url");
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
    await expect(search().execute("q", STRICT, { limit: 2, cursor: raw.toString("base64url") })).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it("rejects a non-strict cursor under strict, while non-strict cursors still ignore scopes (ranking-only, filter hash unchanged)", async () => {
    const plain = await search().execute("q", CTX, { limit: 2 });
    await expect(search().execute("q", { ...CTX, scopes: ["project:a"] }, { limit: 2, cursor: plain.nextCursor })).resolves.toBeDefined();
    await expect(search().execute("q", STRICT, { limit: 2, cursor: plain.nextCursor })).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it("an outstanding strict cursor is rejected once the switch is off", async () => {
    const first = await search().execute("q", STRICT, { limit: 2 });
    const off = makeSearch(referenceIndexQuery(corpus), { scopeFeaturesEnabled: false });
    await expect(off.execute("q", STRICT, { limit: 2, cursor: first.nextCursor })).rejects.toBeInstanceOf(StrictScopeError);
    await expect(off.execute("q", { ...CTX, scopes: ["project:a"] }, { limit: 2, cursor: first.nextCursor })).rejects.toBeInstanceOf(InvalidCursorError);
  });
});

// Port conformance: every IndexQuery implementation honours strict mode (no non-qualifying hit, filtered before the limit) or
// rejects the request. Ignoring the mode is the defect this check exists to catch.
async function conforms(searchCandidates: (req: SearchCandidatesRequest) => Promise<CandidateHit[]>): Promise<boolean> {
  const base: SearchCandidatesRequest = {
    tenantId: CTX.tenantId, viewer: null, viewerGroups: [], vector: [0], queryText: "q", sourceTypes: ["chunk"], accessLevel: "internal", asOf: CTX.asOf,
    includeSuperseded: false, includeExpired: false, limit: 2, scopes: ["project:a"], scopeMode: "strict",
  };
  try {
    const hits = await searchCandidates(base);
    return hits.length === 2 && hits.every((h) => qualifiesForStrictScope(h.factContext?.scopes ?? null, ["project:a"]));
  } catch {
    return true; // rejecting is conforming
  }
}

describe("IndexQuery strict-scope conformance", () => {
  const corpus = [hit("x1", 0.9, ["project:b"]), hit("x2", 0.8, ["project:b"]), hit("m1", 0.2, ["project:a"]), hit("m2", 0.1, ["global"])];

  it("the reference adapter conforms (filters before the limit)", async () => {
    expect(await conforms((r) => referenceIndexQuery(corpus).searchCandidates(r))).toBe(true);
  });

  it("an adapter that rejects strict mode conforms", async () => {
    expect(await conforms(async () => { throw new Error("strict unsupported"); })).toBe(true);
  });

  it("an adapter that ignores the mode, or filters only after the limit, does not conform", async () => {
    expect(await conforms(async (r) => corpus.slice(0, r.limit))).toBe(false);
    expect(await conforms(async (r) => corpus.slice(0, r.limit).filter((h) => qualifiesForStrictScope(h.factContext?.scopes ?? null, ["project:a"])))).toBe(false);
  });
});
