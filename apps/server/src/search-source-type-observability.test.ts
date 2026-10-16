import { describe, expect, it, vi } from "vitest";

import { describeSearchSourceTypes, recordQueryOutcomeCount, recordResultSourceTypes } from "./search-source-type-observability.js";

describe("describeSearchSourceTypes", () => {
  it("warns only when summaries are enabled and the RAPTOR job is not", () => {
    expect(describeSearchSourceTypes(["chunk", "proposition", "summary"], false).warn).toMatch(/summaries enabled but RAPTOR job not enabled/);
    expect(describeSearchSourceTypes(["chunk", "proposition", "summary"], true).warn).toBeUndefined();
    expect(describeSearchSourceTypes(["chunk", "proposition"], false).warn).toBeUndefined();
  });
  it("prints the effective set", () => {
    expect(describeSearchSourceTypes(["chunk", "summary"], true).info).toBe("server: search sourceTypes=chunk,summary");
  });
});

describe("recordResultSourceTypes", () => {
  it("increments by count per type, skips zeros, labels the tenant", () => {
    const add = vi.fn();
    recordResultSourceTypes({ add }, { tenantId: "t1", resultCountBySourceType: { chunk: 7, summary: 2, proposition: 0 } });
    expect(add.mock.calls).toEqual([
      [7, { source_type: "chunk", "knowhow.tenant_id": "t1" }],
      [2, { source_type: "summary", "knowhow.tenant_id": "t1" }],
    ]);
  });
  it("is a no-op when the outcome carries no breakdown", () => {
    const add = vi.fn();
    recordResultSourceTypes({ add }, { tenantId: "t1" });
    expect(add).not.toHaveBeenCalled();
  });
});

describe("recordQueryOutcomeCount", () => {
  it("labels outcome, tenant and the effective route", () => {
    const add = vi.fn();
    recordQueryOutcomeCount({ add }, { tenantId: "t1", route: "lookup" }, "zero_results");
    expect(add).toHaveBeenCalledWith(1, { outcome: "zero_results", "knowhow.tenant_id": "t1", route: "lookup" });
  });
  it("defaults the route to off when the outcome carries none", () => {
    const add = vi.fn();
    recordQueryOutcomeCount({ add }, { tenantId: "t1" }, "ok");
    expect(add).toHaveBeenCalledWith(1, { outcome: "ok", "knowhow.tenant_id": "t1", route: "off" });
  });
});
