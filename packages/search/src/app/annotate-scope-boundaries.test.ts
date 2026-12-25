// Boundary tests for the scope annotator (INV-S1, S2, S3): caller shapes, outcome table, purity, hits without fact context.
import type { FactContext } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

import type { ScoredResult } from "../domain/ranking-policy.js";
import { annotateScope } from "./annotate-scope.js";

const fc = (scopes: string[]): FactContext => ({
  scopes, assertedAt: "2026-01-01T00:00:00Z", effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 1, sensitivity: "internal", environment: null, region: null, components: [],
});
const item = (id: string, scopes: string[] | null): ScoredResult =>
  ({ ref: { type: "chunk", id }, content: id, score: 1, factContext: scopes === null ? null : fc(scopes), summary: null, matchedExcerpt: null, conflictFlag: null }) as ScoredResult;

describe("annotateScope boundaries", () => {
  it.each([[undefined], [[]]])("sends nothing for caller scopes %j (INV-S1)", (caller) => {
    expect(annotateScope([item("a", ["global"])], caller as string[] | undefined)).toBeUndefined();
  });

  it("annotates a single tag caller and keeps an empty page honest (count 0, no outcome)", () => {
    expect(annotateScope([], ["project:a"])).toEqual({ results: [], inScopeCount: 0 });
  });

  it.each<[string, Array<string[] | null>, number, string]>([
    ["every hit in scope", [["project:a"], ["global"], []], 3, "all_in_scope"],
    ["some hits in scope", [["project:a"], ["project:b"]], 1, "mixed"],
    ["no hit in scope", [["project:b"], ["env:prod"]], 0, "none_in_scope"],
    ["only hits without a fact context", [null, null], 0, "none_in_scope"],
    ["one hit in scope among summaries", [null, ["project:a"], null], 1, "mixed"],
  ])("outcome table: %s", (_name, pageScopes, count, outcome) => {
    const out = annotateScope(pageScopes.map((s, i) => item(`h${i}`, s)), ["project:a"])!;
    expect(out.inScopeCount).toBe(count);
    expect(out.outcome).toBe(outcome);
  });

  it("annotates a hit with no fact context as other, but an empty tag list as global", () => {
    const out = annotateScope([item("summary", null), item("untagged", [])], ["project:a"])!;
    expect(out.results.map((r) => r.scopeMatch)).toEqual(["other", "global"]);
  });

  it("keeps order, identity of every other field and does not mutate the page", () => {
    const page = [item("b", ["project:b"]), item("a", ["project:a"]), item("c", ["global"])];
    const snapshot = JSON.stringify(page);
    const out = annotateScope(page, ["project:a"])!;
    expect(out.results.map((r) => r.ref.id)).toEqual(["b", "a", "c"]);
    expect(JSON.stringify(page)).toBe(snapshot);
    expect(out.results.map(({ scopeMatch: _m, ...rest }) => rest)).toEqual(page);
  });

  it("is a total function of the caller's tags: a 20-tag caller and a look-alike caller do not throw", () => {
    const caller = Array.from({ length: 20 }, (_, i) => `project:p${i}`);
    expect(annotateScope([item("a", ["project:p19"])], caller)!.results[0]!.scopeMatch).toBe("project");
    expect(annotateScope([item("a", ["notebook:x"])], ["notebook:x"])!.results[0]!.scopeMatch).toBe("other");
  });
});
