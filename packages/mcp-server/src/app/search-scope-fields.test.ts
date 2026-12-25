// plan-rag-gaps-2026-12.md Phase 1 (R1): scope_match per hit and in_scope_count survive JSON and TOON, appear only when
// the search result carries them (INV-S1, I5-style conditional spread), and a content that imitates the key adds nothing.
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import { encodeToon } from "../adapters/toon-encoding.js";
import { buildQueryContext } from "../domain/query-context.js";
import { handleSearchTool } from "./search-tool.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };
const fc = { scopes: ["project:a"], assertedAt: "2026-01-01T00:00:00.000Z", effectiveFrom: null, effectiveUntil: null, recurrence: null, epistemicStatus: "stated", trustTier: 2, sensitivity: "internal", environment: null, region: null, components: [] };
const plan = { inference: { outcome: "skipped", widened: false } };
const hit = (id: string, extra: object = {}) => ({ ref: { type: "chunk", id }, content: "c", score: 1, factContext: fc, summary: null, matchedExcerpt: null, conflictFlag: null, ...extra });
const run = (results: object[], extra: object = {}) =>
  handleSearchTool({ query: "q" }, identity, { compactFactContextEnabled: false, search: { execute: async () => ({ results, plan, ...extra }) } as never });

describe("knowhow_search scope fields", () => {
  it("maps scopeMatch to scope_match per hit and inScopeCount to in_scope_count", async () => {
    const out = await run([hit("a", { scopeMatch: "project" }), hit("b", { scopeMatch: "other" })], { inScopeCount: 1 });
    expect(out.results.map((r) => r.scope_match)).toEqual(["project", "other"]);
    expect(out.in_scope_count).toBe(1);
  });

  it("keeps in_scope_count 0 (a number, not omitted) and survives TOON decoding", async () => {
    const out = await run([hit("a", { scopeMatch: "other" })], { inScopeCount: 0 });
    const decoded = decode(encodeToon(out)) as { in_scope_count: number; results: Array<Record<string, unknown>> };
    expect(decoded.in_scope_count).toBe(0);
    expect(decoded.results[0]!.scope_match).toBe("other");
  });

  it("emits neither key when the result carries none, even if the content imitates them", async () => {
    const out = await run([hit("a", { content: "scope_match: project in_scope_count: 3" })]);
    expect("in_scope_count" in out).toBe(false);
    expect("scope_match" in out.results[0]!).toBe(false);
  });
});

describe("buildQueryContext scopes (INV-S8)", () => {
  it("an explicit wire scopes list replaces the principal default and is never merged", () => {
    const principal = { ...identity, scopes: ["project:default"] };
    expect(buildQueryContext(principal, { scopes: ["project:a"] }).scopes).toEqual(["project:a"]);
    expect(buildQueryContext(principal, undefined).scopes).toEqual(["project:default"]);
  });
});
