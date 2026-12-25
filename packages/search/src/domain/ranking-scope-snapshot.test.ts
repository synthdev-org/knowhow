// INV-S2 (plan-rag-gaps-2026-12.md Phase 1): RankingPolicy output over fixed fixtures equals the snapshot captured from
// the code BEFORE scope annotation, and the default weights are unchanged.
import { readFileSync } from "node:fs";
import type { CandidateHit, FactContext } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

import { DEFAULT_RANKING_WEIGHTS, RankingPolicy } from "./ranking-policy.js";

const fc = (scopes: string[]): FactContext => ({
  scopes, assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: null, effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
});
const TAGS: string[][] = [
  ["project:a"], ["project:b"], ["group:g"], ["group:h"], ["global"], ["note:r"], ["note:s"], ["note:_"], ["project:a", "group:h"], ["global", "project:b"], [],
];
const CALLERS: Array<string[] | undefined> = [undefined, [], ["project:a"], ["group:g"], ["note:r"], ["project:a", "group:g", "global", "note:r"], ["global"]];
const candidates: CandidateHit[] = TAGS.map((scopes, i) => ({
  ref: { type: "chunk", id: `c${String(i).padStart(2, "0")}` }, content: "x", baseScore: 0.8, factContext: fc(scopes),
  summary: null, matchedExcerpt: null, conflictFlag: null,
}));

describe("ranking is untouched by scope annotation (INV-S2)", () => {
  it("matches the pre-change snapshot for every caller scope set", () => {
    const policy = new RankingPolicy();
    const snapshot = CALLERS.map((callerScopes) =>
      policy.rank(candidates, { asOf: "2026-01-01T00:00:00Z", callerScopes, isQuestionSeekingQuery: false }).map((r) => [r.ref.id, r.score]),
    );
    expect(JSON.stringify(snapshot)).toBe(readFileSync(new URL("../../test-fixtures/ranking-scope-snapshot.json", import.meta.url), "utf8").trim());
  });
  it("keeps DEFAULT_RANKING_WEIGHTS.scope", () => {
    expect(DEFAULT_RANKING_WEIGHTS.scope).toEqual({ exactProject: 1.0, group: 0.95, global: 0.85, differentProject: 0.25, noteSameRepo: 0.7, noteOther: 0.4 });
    expect(DEFAULT_RANKING_WEIGHTS.scopeNoFilter).toEqual({ global: 1.0, group: 0.95, project: 0.8 });
  });
});
