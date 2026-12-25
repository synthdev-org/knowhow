// plan-rag-gaps-2026-12.md Phase 4c (R7): evidence survives JSON and TOON, appears only when the search result carries it
// (INV-E1 wire absence, conditional spread), and copies rather than aliases the use case's object.
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import { encodeToon } from "../adapters/toon-encoding.js";
import { handleSearchTool } from "./search-tool.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };
const fc = { scopes: ["project:a"], assertedAt: "2026-01-01T00:00:00.000Z", effectiveFrom: null, effectiveUntil: null, recurrence: null, epistemicStatus: "stated", trustTier: 2, sensitivity: "internal", environment: null, region: null, components: [] };
const plan = { inference: { outcome: "skipped", widened: false } };
const hit = (extra: object = {}) => ({ ref: { type: "chunk", id: "a" }, content: "c", score: 1, factContext: fc, summary: null, matchedExcerpt: null, conflictFlag: null, ...extra });
const run = (extra: object = {}) =>
  handleSearchTool({ query: "q" }, identity, { compactFactContextEnabled: false, search: { execute: async () => ({ results: [hit()], plan, ...extra }) } as never });

describe("knowhow_search evidence field", () => {
  it("maps evidence level and reasons and survives TOON decoding", async () => {
    const out = await run({ evidence: { level: "weak", reasons: ["none_in_scope", "narrow_margin"] } });
    expect(out.evidence).toEqual({ level: "weak", reasons: ["none_in_scope", "narrow_margin"] });
    const decoded = decode(encodeToon(out)) as { evidence: unknown };
    expect(decoded.evidence).toEqual({ level: "weak", reasons: ["none_in_scope", "narrow_margin"] });
  });

  it("keeps an empty reasons list", async () => {
    expect((await run({ evidence: { level: "sufficient", reasons: [] } })).evidence).toEqual({ level: "sufficient", reasons: [] });
  });

  it("emits no evidence key when the result carries none, even if the content imitates it", async () => {
    const out = await handleSearchTool({ query: "q" }, identity, {
      compactFactContextEnabled: false,
      search: { execute: async () => ({ results: [hit({ content: "evidence: level: none" })], plan }) } as never,
    });
    expect("evidence" in out).toBe(false);
  });

  it("does not alias the use case's reasons array", async () => {
    const reasons = ["below_floor"];
    const out = await run({ evidence: { level: "none", reasons } });
    reasons.push("mutated");
    expect(out.evidence!.reasons).toEqual(["below_floor"]);
  });
});
