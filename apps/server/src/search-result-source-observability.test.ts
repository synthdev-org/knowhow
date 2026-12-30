import { MEMORY_ORIGINS } from "@knowhow/search";
import { describe, expect, it } from "vitest";

import { bucketResultSource, loadUnverifiedSources, RESULT_SOURCE_LABELS, recordResultsReturned, seedCursorRejectedLabels, seedResultSourceLabels } from "./search-result-source-observability.js";

function fakeCounter() {
  const points: Array<{ value: number; attributes: Record<string, string> }> = [];
  return { points, add: (value: number, attributes: Record<string, string>) => void points.push({ value, attributes }) };
}

describe("search_cursor_rejected_total{reason,has_viewer}", () => {
  it("seeds every reason x has_viewer series at 0 (10 series)", () => {
    const counter = fakeCounter();
    seedCursorRejectedLabels(counter);
    expect(counter.points).toHaveLength(10);
    expect(counter.points.every((p) => p.value === 0)).toBe(true);
    expect(counter.points).toContainEqual({ value: 0, attributes: { reason: "filter_hash", has_viewer: "true" } });
    expect(counter.points).toContainEqual({ value: 0, attributes: { reason: "malformed", has_viewer: "false" } });
  });
});

describe("search_results_returned_total{source}", () => {
  it("counts known sources under their own label and everything else under other", () => {
    const counter = fakeCounter();
    recordResultsReturned(counter, ["agent-notes", "agent-notes", "code", "", "summary"]);
    expect(counter.points).toEqual([
      { value: 2, attributes: { source: "agent-notes" } },
      { value: 1, attributes: { source: "code" } },
      { value: 2, attributes: { source: "other" } },
    ]);
  });

  it("cannot create a label from a hostile source value", () => {
    const counter = fakeCounter();
    const hostile = ["x".repeat(10_000), 'evil"} injected{', "agent-notes\n", "__proto__", "constructor", "AGENT-NOTES"];
    recordResultsReturned(counter, hostile);
    const labels = counter.points.map((p) => p.attributes.source);
    expect(new Set(labels)).toEqual(new Set(["other"]));
    expect(bucketResultSource("toString")).toBe("other");
  });

  it("emits only labels from the closed set, including when seeded", () => {
    const counter = fakeCounter();
    seedResultSourceLabels(counter);
    const allowed = new Set<string>([...RESULT_SOURCE_LABELS, "other"]);
    expect(counter.points.every((p) => allowed.has(p.attributes.source) && p.value === 0)).toBe(true);
    expect(counter.points).toHaveLength(allowed.size);
  });

  it("emits nothing for an empty page", () => {
    const counter = fakeCounter();
    recordResultsReturned(counter, []);
    expect(counter.points).toEqual([]);
  });
});

describe("SEARCH_UNVERIFIED_SOURCES", () => {
  it("defaults to agent-notes with origin agent_note", () => {
    expect([...loadUnverifiedSources({})]).toEqual([["agent-notes", "agent_note"], ["agent-beliefs", "agent_belief"]]);
  });
  it("parses a list, trims, and derives an origin for other sources", () => {
    expect([...loadUnverifiedSources({ SEARCH_UNVERIFIED_SOURCES: " agent-notes , my-source ," })]).toEqual([
      ["agent-notes", "agent_note"],
      ["my-source", "my_source"],
      ["agent-beliefs", "agent_belief"],
    ]);
  });
  it("turns marking off for an explicitly empty value", () => {
    expect([...loadUnverifiedSources({ SEARCH_UNVERIFIED_SOURCES: "" })]).toEqual([["agent-beliefs", "agent_belief"]]);
  });
  // plan-memory-reflect.md Phase 0 (a): reflect keys memory eligibility on these server-set labels (search/ cannot import them).
  it("assigns exactly the origin labels search/'s MEMORY_ORIGINS recognises to the two memory sources, under every override", () => {
    for (const env of [{}, { SEARCH_UNVERIFIED_SOURCES: "" }, { SEARCH_UNVERIFIED_SOURCES: "other" }]) {
      const origins = loadUnverifiedSources(env);
      expect(MEMORY_ORIGINS.has(origins.get("agent-beliefs") ?? "")).toBe(true);
    }
    expect(MEMORY_ORIGINS.has(loadUnverifiedSources({}).get("agent-notes") ?? "")).toBe(true);
    expect(new Set([loadUnverifiedSources({}).get("agent-notes"), loadUnverifiedSources({}).get("agent-beliefs")])).toEqual(MEMORY_ORIGINS);
  });
});
