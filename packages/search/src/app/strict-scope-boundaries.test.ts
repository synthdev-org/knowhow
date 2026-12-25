// Strict-mode cap boundaries at the Search layer (INV-S11): exactly 20 entries / 100 characters pass, 21 / 101 / empty fail closed,
// and duplicates collapse BEFORE the count. The mcp-server builder counts raw entries (separate unit tests there).
import type { CandidateHit, IndexQuery } from "@knowhow/indexing";
import { describe, expect, it, vi } from "vitest";

import type { QueryContext } from "../domain/query-context.js";
import { QueryPlanner } from "../domain/query-planner.js";
import { RankingPolicy } from "../domain/ranking-policy.js";
import { StrictScopeError } from "./errors.js";
import { Search } from "./search.js";

const CTX: QueryContext = { tenantId: "11111111-1111-1111-1111-111111111111", asOf: "2026-01-01T00:00:00Z", accessLevel: "internal", includeSuperseded: false, scopeMode: "strict" };
const hit: CandidateHit = {
  ref: { type: "chunk", id: "a" }, content: "a", baseScore: 0.9, summary: null, matchedExcerpt: null, conflictFlag: null,
  factContext: { scopes: ["global"], assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null, epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [] },
};
function search(on = true) {
  const searchCandidates = vi.fn(async () => [hit]);
  const s = new Search({
    embedder: { embed: vi.fn(async () => new Array(384).fill(0.1)), dimensions: 384, model: "fake" },
    queryRewriter: { hypotheticalAnswer: vi.fn(async () => "x") } as never,
    indexQuery: { searchCandidates, relatedEntitiesFor: vi.fn(async () => ({})) } as unknown as IndexQuery,
    queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: vi.fn(), model: "fake" } as never,
    scopeFeaturesEnabled: on,
  });
  return { s, searchCandidates };
}
const tags = (n: number) => Array.from({ length: n }, (_, i) => `project:p${i}`);

describe("strict scope caps", () => {
  it.each([[1], [19], [20]])("accepts %i entries", async (n) => {
    const { s, searchCandidates } = search();
    await s.execute("q", { ...CTX, scopes: tags(n) });
    expect(searchCandidates).toHaveBeenCalledOnce();
  });

  it.each([[21], [30]])("rejects %i entries before any retrieval", async (n) => {
    const { s, searchCandidates } = search();
    await expect(s.execute("q", { ...CTX, scopes: tags(n) })).rejects.toMatchObject({ name: "StrictScopeError", reason: "invalid" });
    expect(searchCandidates).not.toHaveBeenCalled();
  });

  it("counts UNIQUE entries: 21 entries with one duplicate are 20 and pass", async () => {
    const { s } = search();
    await expect(s.execute("q", { ...CTX, scopes: [...tags(20), "project:p0"] })).resolves.toBeDefined();
  });

  it("accepts a 100-character tag and rejects a 101-character one", async () => {
    const { s } = search();
    await expect(s.execute("q", { ...CTX, scopes: ["x".repeat(100)] })).resolves.toBeDefined();
    await expect(s.execute("q", { ...CTX, scopes: ["x".repeat(101)] })).rejects.toBeInstanceOf(StrictScopeError);
  });

  it("rejects an empty-string tag even next to valid ones", async () => {
    const { s } = search();
    await expect(s.execute("q", { ...CTX, scopes: ["project:a", ""] })).rejects.toMatchObject({ reason: "invalid" });
  });

  it("rejects empty and absent scopes with reason empty, and the switch off with flag_off (checked first)", async () => {
    await expect(search().s.execute("q", { ...CTX, scopes: [] })).rejects.toMatchObject({ reason: "empty" });
    await expect(search().s.execute("q", { ...CTX })).rejects.toMatchObject({ reason: "empty" });
    await expect(search(false).s.execute("q", { ...CTX, scopes: tags(30) })).rejects.toMatchObject({ reason: "flag_off" });
  });
});
