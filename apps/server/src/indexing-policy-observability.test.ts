import { describe, expect, it } from "vitest";

import { createLlmSkippedRecorder } from "./indexing-policy-observability.js";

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
