// INV-S3 (total, deterministic) and INV-S4 (group requires overlap), plan-rag-gaps-2026-12.md Phase 1.
import { describe, expect, it } from "vitest";

import { classifyScopes, scopeMatch, type ScopeMatch } from "./scope-match.js";

describe("classifyScopes", () => {
  it("splits tags by kind and ignores unknown kinds", () => {
    expect(classifyScopes(["project:a", "group:g", "global", "note:r", "env:prod"])).toEqual({
      notes: ["note:r"], projects: ["project:a"], groups: ["group:g"], hasGlobal: true,
    });
  });
});

describe("scopeMatch table", () => {
  it.each<[string, string[], string[], ScopeMatch]>([
    ["project overlap", ["project:a"], ["project:a"], "project"],
    ["other project", ["project:b"], ["project:a"], "other"],
    ["project beats group and global", ["global", "group:g", "project:a"], ["project:a", "group:g"], "project"],
    ["group held by the caller", ["group:g"], ["group:g"], "group"],
    ["group NOT held (INV-S4)", ["group:g"], ["project:a"], "other"],
    ["group beats global", ["group:g", "global"], ["group:g"], "group"],
    ["foreign group falls to global", ["group:h", "global"], ["group:g"], "global"],
    ["global", ["global"], ["project:a"], "global"],
    ["empty hit scopes are untagged, not other", [], ["project:a"], "global"],
    ["unknown tag only", ["env:prod"], ["project:a"], "other"],
    ["same-repo note", ["note:r"], ["note:r"], "note"],
    ["other-repo note", ["note:s"], ["note:r"], "other"],
    ["reserved note:_ is never same-repo", ["note:_"], ["note:_"], "other"],
    ["note never falls through to project tiers", ["note:s", "project:a"], ["project:a"], "other"],
    ["empty caller scopes", ["project:a"], [], "other"],
  ])("%s", (_name, hit, caller, expected) => {
    expect(scopeMatch(hit, caller)).toBe(expected);
  });
});

describe("scopeMatch property (INV-S3)", () => {
  const TAGS = ["project:a", "project:b", "group:g", "group:h", "global", "note:r", "note:s", "note:_", "env:x"];
  // Deterministic enumeration of every subset pair of a small tag universe: exhaustive instead of random.
  const subsets = (tags: string[]): string[][] => tags.reduce<string[][]>((acc, t) => [...acc, ...acc.map((s) => [...s, t])], [[]]);

  it("is total, deterministic and agrees with an independent oracle over every tag-set pair", () => {
    const universe = TAGS.slice(0, 8);
    const all = subsets(universe);
    for (const hit of all) {
      for (const caller of subsets(["project:a", "group:g", "global", "note:r", "note:_"])) {
        const got = scopeMatch(hit, caller);
        expect(["project", "group", "global", "note", "other"]).toContain(got);
        expect(scopeMatch(hit, caller)).toBe(got);
        expect(got).toBe(oracle(hit, caller));
      }
    }
  });
});

// Written differently from the implementation: first matching rule from a list.
function oracle(hit: string[], caller: string[]): ScopeMatch {
  const holds = (t: string) => caller.includes(t);
  if (hit.some((t) => t.startsWith("note:"))) return hit.some((t) => t.startsWith("note:") && t !== "note:_" && holds(t)) ? "note" : "other";
  if (hit.some((t) => t.startsWith("project:") && holds(t))) return "project";
  if (hit.some((t) => t.startsWith("group:") && holds(t))) return "group";
  if (hit.includes("global") || hit.length === 0) return "global";
  return "other";
}
