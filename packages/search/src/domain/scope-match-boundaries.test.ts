// Boundary tables for scopeMatch/classifyScopes (INV-S3/S4): look-alike tags, case, empty values, caller shapes, purity.
import { describe, expect, it } from "vitest";

import { classifyScopes, scopeMatch, type ScopeMatch } from "./scope-match.js";

describe("scopeMatch look-alikes and shapes", () => {
  it.each<[string, string[], string[], ScopeMatch]>([
    ["a notebook: tag is not a note", ["notebook:x"], ["notebook:x"], "other"],
    ["a note-prefixed tag without a colon is not a note", ["note"], ["note"], "other"],
    ["globalx is not global", ["globalx"], ["project:a"], "other"],
    ["xglobal is not global", ["xglobal"], ["project:a"], "other"],
    ["Global and GLOBAL are not global (case-sensitive)", ["Global", "GLOBAL"], ["project:a"], "other"],
    ["Project:a is not a project tag even when held", ["Project:a"], ["Project:a"], "other"],
    ["Group:g is not a group tag even when held", ["Group:g"], ["Group:g"], "other"],
    ["groupie:g is not a group tag", ["groupie:g"], ["groupie:g"], "other"],
    ["project: with an empty value matches only the exact held tag", ["project:"], ["project:"], "project"],
    ["project: with an empty value is not another project's", ["project:"], ["project:a"], "other"],
    ["a project tag the caller lacks, next to a held one", ["project:b", "project:a"], ["project:a"], "project"],
    ["a 130-character project tag matches exactly", [`project:${"x".repeat(122)}`], [`project:${"x".repeat(122)}`], "project"],
    ["a 130-character tag differing in the last character does not", [`project:${"x".repeat(122)}`], [`project:${"x".repeat(121)}y`], "other"],
    ["caller order and duplicates do not matter", ["group:g"], ["x", "group:g", "group:g", "y"], "group"],
    ["a note beats a held global caller tag", ["note:r", "global"], ["global", "note:r"], "note"],
    ["a note with a foreign repo and a held project is other", ["note:s", "project:a"], ["project:a", "note:r"], "other"],
    ["note: with an empty value matches only itself", ["note:"], ["note:"], "note"],
    ["a note:_ next to a held note is same-repo", ["note:_", "note:r"], ["note:r"], "note"],
    ["an untagged hit is global whatever the caller holds", [], [], "global"],
    ["a global hit with an empty caller is global", ["global"], [], "global"],
  ])("%s", (_name, hit, caller, expected) => {
    expect(scopeMatch(hit, caller)).toBe(expected);
  });

  it("does not mutate its inputs and is deterministic", () => {
    const hit = ["group:g", "project:a", "global"];
    const caller = ["project:a"];
    const before = JSON.stringify([hit, caller]);
    const first = scopeMatch(hit, caller);
    expect(scopeMatch(hit, caller)).toBe(first);
    expect(JSON.stringify([hit, caller])).toBe(before);
  });
});

describe("classifyScopes boundaries", () => {
  it("keeps duplicates and order within a kind and never mixes kinds", () => {
    expect(classifyScopes(["project:b", "project:a", "project:b", "global", "global"])).toEqual({ notes: [], projects: ["project:b", "project:a", "project:b"], groups: [], hasGlobal: true });
  });
  it("treats look-alikes as no kind at all", () => {
    expect(classifyScopes(["notebook:x", "globalx", "Project:a", "group", "Global"])).toEqual({ notes: [], projects: [], groups: [], hasGlobal: false });
  });
  it("returns an empty classification for no tags", () => {
    expect(classifyScopes([])).toEqual({ notes: [], projects: [], groups: [], hasGlobal: false });
  });
});
