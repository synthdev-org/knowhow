// INV-S1 (plan-rag-gaps-2026-12.md Phase 1): a search without query_context.scopes renders byte-identically to the
// output captured from the code BEFORE scope annotation existed (test-fixtures/search-no-scopes.{json,toon}).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { encodeToon } from "../adapters/toon-encoding.js";
import { handleSearchTool } from "./search-tool.js";

const fc = (scopes: string[]) => ({
  scopes, assertedAt: "2026-01-01T00:00:00.000Z", effectiveFrom: null, effectiveUntil: null, recurrence: null,
  epistemicStatus: "stated", trustTier: 2, sensitivity: "internal", environment: null, region: null, components: [],
});
const hit = (id: string, scopes: string[] | null, extra: object = {}) => ({
  ref: { type: "chunk", id }, content: `content ${id}`, score: 0.5, factContext: scopes === null ? null : fc(scopes),
  summary: null, matchedExcerpt: null, conflictFlag: null, ...extra,
});
const RESULTS = [
  hit("c1", ["project:a"]),
  hit("c2", ["group:g", "global"]),
  hit("c3", null),
  hit("c4", ["note:repo"], { unverified: true, origin: "agent_note" }),
];
const fixture = (name: string): string => readFileSync(new URL(`../../test-fixtures/${name}`, import.meta.url), "utf8");
const run = () =>
  handleSearchTool({ query: "q" }, { tenantId: "t", accessLevel: "internal" } as never, {
    compactFactContextEnabled: false,
    search: { execute: async () => ({ results: RESULTS as never, nextCursor: "c1", plan: { inference: { outcome: "skipped", widened: false } } }) } as never,
  });

describe("no-scopes search output is byte-identical to the pre-annotation capture (INV-S1)", () => {
  it("JSON", async () => {
    expect(JSON.stringify(await run(), null, 2) + "\n").toBe(fixture("search-no-scopes.json"));
  });
  it("TOON", async () => {
    expect(encodeToon(await run()) + "\n").toBe(fixture("search-no-scopes.toon"));
  });
});
