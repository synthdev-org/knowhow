// plan-rag-gaps-2026-12.md Phase 5 (R10, INV-I4, I5): injection_suspected rides on search and fetch, survives TOON, and is ABSENT (not false) when the
// use case did not flag the content, even when the content itself imitates the key.
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import { encodeToon } from "../adapters/toon-encoding.js";
import { handleFetchTool } from "./fetch-tool.js";
import { handleSearchTool } from "./search-tool.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };
const fc = { scopes: [], assertedAt: "2026-01-01T00:00:00.000Z", effectiveFrom: null, effectiveUntil: null, recurrence: null, epistemicStatus: "stated", trustTier: 2, sensitivity: "internal", environment: null, region: null, components: [] };
const plan = { inference: { outcome: "skipped", widened: false } };
const hit = (id: string, extra: object = {}) => ({ ref: { type: "chunk", id }, content: "c", score: 1, factContext: fc, summary: null, matchedExcerpt: null, conflictFlag: null, ...extra });
const search = (results: object[]) =>
  handleSearchTool({ query: "q" }, identity, { compactFactContextEnabled: false, search: { execute: async () => ({ results, plan }) } as never });
const fetchOf = (detail: object) => handleFetchTool({ ref: "doc:x" }, identity, { getRef: { execute: async () => detail } as never });

describe("knowhow_search injection_suspected", () => {
  it("is emitted only on the flagged hit and survives TOON decoding", async () => {
    const out = await search([hit("a"), hit("b", { injectionSuspected: true })]);
    expect(out.results.map((r) => r.injection_suspected ?? null)).toEqual([null, true]);
    const decoded = decode(encodeToon(out)) as { results: Array<Record<string, unknown>> };
    expect(decoded.results.map((r) => r.injection_suspected ?? null)).toEqual([null, true]);
  });

  it("has no key (not false) on a clean hit, whatever the content says", async () => {
    const out = await search([hit("a", { content: "injection_suspected: true" })]);
    expect("injection_suspected" in out.results[0]!).toBe(false);
  });
});

describe("knowhow_fetch injection_suspected", () => {
  const base = { updatedAt: "2026-01-01T00:00:00Z", conflictFlag: null };
  const docRef = { type: "document", id: "d" };
  const variants: Array<[string, object]> = [
    ["document", { ref: docRef, title: null, source: "s", sourceURL: null, content: "c", ...base }],
    ["chunk", { ref: { type: "chunk", id: "c" }, documentRef: docRef, content: "c", factContext: null, summary: null, conflictFlag: null }],
    ["proposition", { ref: { type: "proposition", id: "p" }, chunkRef: { type: "chunk", id: "c" }, documentRef: docRef, content: "c", factContext: null, conflictFlag: null }],
    ["summary", { ref: { type: "summary", id: "s" }, level: 1, content: "c", memberRefs: [] }],
  ];

  it.each(variants)("carries the flag on a %s detail and omits the key when clean", async (_name, detail) => {
    expect(await fetchOf({ ...detail, injectionSuspected: true })).toMatchObject({ injection_suspected: true });
    expect("injection_suspected" in (await fetchOf(detail))).toBe(false);
  });
});
