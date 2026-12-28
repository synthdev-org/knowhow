import { describe, expect, it } from "vitest";

import { resolveObservationTier, type ObservationStage } from "./observation-model-tier.js";

describe("resolveObservationTier", () => {
  const cases: Array<[string, ObservationStage, "general" | "indexing" | null, "general" | "indexing" | null, "general" | "indexing", "general" | "indexing"]> = [
    ["no overrides: grouping follows modelTier", "grouping", null, null, "general", "general"],
    ["no overrides: belief follows modelTier", "belief", null, null, "indexing", "indexing"],
    ["grouping override wins for grouping", "grouping", "general", null, "indexing", "general"],
    ["grouping override is ignored for belief", "belief", "general", null, "indexing", "indexing"],
    ["belief override wins for belief", "belief", null, "general", "indexing", "general"],
    ["belief override is ignored for grouping", "grouping", null, "general", "indexing", "indexing"],
    ["override equal to the default", "belief", "indexing", "indexing", "indexing", "indexing"],
  ];
  it.each(cases)("%s", (_n, stage, groupingModelTier, beliefModelTier, modelTier, want) => {
    expect(resolveObservationTier({ modelTier, groupingModelTier, beliefModelTier }, stage)).toBe(want);
  });
});
