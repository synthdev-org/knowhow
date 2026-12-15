import { describe, expect, it } from "vitest";

import { createLlmSkippedRecorder, createWikiRestrictedRecorder } from "./indexing-policy-observability.js";

describe("createLlmSkippedRecorder", () => {
  it("counts one per skipped layer with only layer and reason labels", () => {
    const adds: Array<{ v: number; a: Record<string, string> }> = [];
    let name = "";
    const record = createLlmSkippedRecorder({
      createCounter: (n) => {
        name = n;
        return { add: (v, a) => void adds.push({ v, a }) };
      },
    });

    record({ layer: "enrich_chunk", reason: "policy" });
    record({ layer: "entities", reason: "fail_closed" });

    expect(name).toBe("indexing_llm_skipped_total");
    expect(adds).toEqual([
      { v: 1, a: { layer: "enrich_chunk", reason: "policy" } },
      { v: 1, a: { layer: "entities", reason: "fail_closed" } },
    ]);
  });
});

describe("createWikiRestrictedRecorder", () => {
  it("adds one to wiki_page_synthesis_restricted_total per call", () => {
    const adds: number[] = [];
    let name = "";
    const record = createWikiRestrictedRecorder({
      createCounter: (n) => {
        name = n;
        return { add: (v) => void adds.push(v) };
      },
    });
    record();
    record();
    expect(name).toBe("wiki_page_synthesis_restricted_total");
    expect(adds).toEqual([1, 1]);
  });
});
