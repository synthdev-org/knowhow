import { describe, expect, it } from "vitest";

import { createLlmSkippedRecorder, createWikiRestrictedRecorder } from "./indexing-policy-observability.js";

describe("createLlmSkippedRecorder", () => {
  function recorder() {
    const adds: Array<{ name: string; v: number; a: Record<string, string> }> = [];
    const record = createLlmSkippedRecorder({
      createCounter: (name) => ({ add: (v, a) => void adds.push({ name, v, a }) }),
    });
    return { adds, record };
  }

  it("counts one per skipped layer with only layer and reason labels", () => {
    const { adds, record } = recorder();
    record({ layer: "enrich_chunk", reason: "fail_closed", tier: "source" });
    expect(adds).toEqual([{ name: "indexing_llm_skipped_total", v: 1, a: { layer: "enrich_chunk", reason: "fail_closed" } }]);
  });

  it("also counts a deliberate skip by the tier that decided, and never a fail_closed one", () => {
    const { adds, record } = recorder();
    record({ layer: "propositions", reason: "policy", tier: "project" });
    record({ layer: "entities", reason: "fail_closed", tier: "source" });
    expect(adds.filter((x) => x.name === "indexing_llm_skipped_by_policy_total")).toEqual([
      { name: "indexing_llm_skipped_by_policy_total", v: 1, a: { tier: "project" } },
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
