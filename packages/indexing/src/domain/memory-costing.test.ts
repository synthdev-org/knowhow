import { describe, expect, it } from "vitest";

import { DEFAULT_MEMORY_COSTING, MEMORY_COSTING_FIELDS, validateMemoryCostingPatch } from "./memory-costing.js";

const bad = (patch: unknown) => {
  const r = validateMemoryCostingPatch(patch);
  return r.ok ? null : r.errors;
};

describe("reflect settings", () => {
  it("default off with no limit and 6 calls per minute", () => {
    expect(DEFAULT_MEMORY_COSTING).toMatchObject({ reflectEnabled: false, reflectSpendLimitMicroUsd: null, reflectMemberRatePerMin: 6 });
  });
  it("reflectEnabled is a boolean, the reflect limit an integer micro-USD or null", () => {
    expect(validateMemoryCostingPatch({ reflectEnabled: true, reflectSpendLimitMicroUsd: null }).ok).toBe(true);
    for (const v of ["yes", 1, null]) expect(bad({ reflectEnabled: v })).not.toBeNull();
    for (const v of [1.5, -1, "5"]) expect(bad({ reflectSpendLimitMicroUsd: v })).not.toBeNull();
  });
});

describe("validateMemoryCostingPatch", () => {
  it("accepts a partial patch and returns only the supplied fields", () => {
    expect(validateMemoryCostingPatch({ observationsEnabled: true, alertPct: 80 })).toEqual({
      ok: true,
      patch: { observationsEnabled: true, alertPct: 80 },
    });
  });

  it("drops undefined values and rejects a patch that is then empty", () => {
    expect(bad({})).toEqual([{ field: "", reason: "empty_patch" }]);
    expect(bad({ alertPct: undefined })).toEqual([{ field: "", reason: "empty_patch" }]);
  });

  it("rejects a non-object body", () => {
    for (const body of [null, 5, "x", []]) expect(bad(body)).toEqual([{ field: "", reason: "invalid" }]);
  });

  it("rejects unknown fields so a typo is never a silent no-op", () => {
    expect(bad({ observationsEnabld: true })).toEqual([{ field: "observationsEnabld", reason: "unknown_field" }]);
    expect(bad({ lastRunAt: "2026-01-01" })).toEqual([{ field: "lastRunAt", reason: "unknown_field" }]); // read-only
  });

  it("money is an integer in micro-USD: no floats, strings, negatives or unsafe values", () => {
    expect(validateMemoryCostingPatch({ spendLimitMicroUsd: 0 }).ok).toBe(true);
    expect(validateMemoryCostingPatch({ spendLimitMicroUsd: 5_000_000 }).ok).toBe(true);
    for (const v of [1.5, -1, "5", Number.NaN, Infinity, 2 ** 60]) expect(bad({ spendLimitMicroUsd: v })).not.toBeNull();
  });

  it.each([
    ["perRunTokenCap", 1, 100_000_000],
    ["clusterSizeCap", 2, 200],
    ["minIntervalMinutes", 1, 525_600],
    ["defaultTtlDays", 1, 3650],
    ["llmConcurrency", 1, 16],
    ["alertPct", 1, 99],
    ["reflectMemberRatePerMin", 1, 600],
  ] as const)("%s accepts %i..%i and rejects outside and non-integers", (field, min, max) => {
    expect(validateMemoryCostingPatch({ [field]: min }).ok).toBe(true);
    expect(validateMemoryCostingPatch({ [field]: max }).ok).toBe(true);
    expect(bad({ [field]: min - 1 })).toEqual([{ field, reason: "invalid" }]);
    expect(bad({ [field]: max + 1 })).toEqual([{ field, reason: "invalid" }]);
    expect(bad({ [field]: min + 0.5 })).toEqual([{ field, reason: "invalid" }]);
  });

  it("null clears only the nullable fields", () => {
    for (const f of ["spendLimitMicroUsd", "perRunTokenCap", "groupingModelTier", "beliefModelTier", "defaultTtlDays", "alertPct"]) {
      expect(validateMemoryCostingPatch({ [f]: null }).ok).toBe(true);
    }
    for (const f of ["observationsEnabled", "period", "modelTier", "clusterSizeCap", "minIntervalMinutes", "llmConcurrency"]) {
      expect(bad({ [f]: null })).toEqual([{ field: f, reason: "invalid" }]);
    }
  });

  it("enums are closed: tiers general|indexing, periods daily|monthly, no free-text model names", () => {
    for (const f of ["modelTier", "groupingModelTier", "beliefModelTier"]) {
      expect(validateMemoryCostingPatch({ [f]: "general" }).ok).toBe(true);
      expect(validateMemoryCostingPatch({ [f]: "indexing" }).ok).toBe(true);
      expect(bad({ [f]: "gpt-5" })).toEqual([{ field: f, reason: "invalid" }]);
    }
    expect(validateMemoryCostingPatch({ period: "daily" }).ok).toBe(true);
    expect(bad({ period: "weekly" })).toEqual([{ field: "period", reason: "invalid" }]);
  });

  it("captureAllowed is a real boolean, not nullable, and defaults to allowed", () => {
    expect(validateMemoryCostingPatch({ captureAllowed: false }).ok).toBe(true);
    expect(bad({ captureAllowed: "false" })).toEqual([{ field: "captureAllowed", reason: "invalid" }]);
    expect(bad({ captureAllowed: null })).toEqual([{ field: "captureAllowed", reason: "invalid" }]);
    expect(DEFAULT_MEMORY_COSTING.captureAllowed).toBe(true);
  });

  it("observationsEnabled must be a real boolean", () => {
    expect(bad({ observationsEnabled: "true" })).toEqual([{ field: "observationsEnabled", reason: "invalid" }]);
  });

  it("reports every bad field, not just the first", () => {
    expect(bad({ alertPct: 0, llmConcurrency: 99 })).toHaveLength(2);
  });

  it("defaults cover every settable field, are valid, and keep observations off", () => {
    expect(Object.keys(DEFAULT_MEMORY_COSTING).sort()).toEqual([...MEMORY_COSTING_FIELDS].sort());
    expect(validateMemoryCostingPatch({ ...DEFAULT_MEMORY_COSTING }).ok).toBe(true);
    expect(DEFAULT_MEMORY_COSTING.observationsEnabled).toBe(false);
  });
});
