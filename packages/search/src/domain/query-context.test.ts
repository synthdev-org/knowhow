// Unit tests for QueryContext -> HardFilterContext field-selection (the
// scoring-split boundary: spec-search.md, docs/plans/plan-phase-4.md "the
// crux"). Pins toHardFilterContext's own mapping — which fields it keeps vs
// drops — independent of anything that consumes its output (e.g. the cursor
// codec's filterHash), so the invariant is verified at its source rather
// than only incidentally through a downstream helper.

import { describe, expect, it } from "vitest";
import { toHardFilterContext } from "./query-context.js";
import type { QueryContext } from "./query-context.js";

const FULL_CONTEXT: QueryContext = {
  tenantId: "tenant-1",
  scopes: ["project:go"],
  asOf: "2026-07-24T00:00:00Z",
  accessLevel: "internal",
  environment: "production",
  region: "uk",
  components: ["billing"],
  includeSuperseded: false,
  includeExpired: true,
};

describe("toHardFilterContext", () => {
  it("keeps exactly the hard-filter fields (tenantId/accessLevel/asOf/includeSuperseded/includeExpired/includePastExpired)", () => {
    expect(toHardFilterContext(FULL_CONTEXT)).toEqual({
      tenantId: "tenant-1",
      accessLevel: "internal",
      asOf: "2026-07-24T00:00:00Z",
      includeSuperseded: false,
      includeExpired: true,
      includePastExpired: false,
    });
  });

  it("drops scopes/environment/region/components even when present on the input (they are ranking signals, not hard filters)", () => {
    const result = toHardFilterContext(FULL_CONTEXT);

    expect(result).not.toHaveProperty("scopes");
    expect(result).not.toHaveProperty("environment");
    expect(result).not.toHaveProperty("region");
    // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md, WP4)
    // — components is explicitly excluded from HardFilterContext, same
    // ranking-only treatment as scopes/environment/region above.
    expect(result).not.toHaveProperty("components");
  });

  it("drops scopes/environment/region/components even when they are absent/null on the input", () => {
    const minimalContext: QueryContext = {
      tenantId: "tenant-2",
      asOf: "2026-07-24T00:00:00Z",
      accessLevel: "public",
      environment: null,
      region: null,
      includeSuperseded: true,
      includeExpired: false,
    };

    expect(toHardFilterContext(minimalContext)).toEqual({
      tenantId: "tenant-2",
      accessLevel: "public",
      asOf: "2026-07-24T00:00:00Z",
      includeSuperseded: true,
      includeExpired: false,
      includePastExpired: false,
    });
  });
});

// Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
// Assumption A8.2) — includeExpired's tri-state.
describe("toHardFilterContext — includeExpired tri-state (Decision D3)", () => {
  it("resolves an omitted (undefined) includeExpired to false, same as an explicit false", () => {
    const omitted: QueryContext = {
      tenantId: "tenant-3",
      asOf: "2026-07-24T00:00:00Z",
      accessLevel: "public",
      includeSuperseded: false,
      // includeExpired deliberately omitted — the caller-omitted tri-state.
    };

    expect(toHardFilterContext(omitted).includeExpired).toBe(false);
  });

  it("always resolves includePastExpired to false — this function never applies inference-widening on its own", () => {
    expect(toHardFilterContext(FULL_CONTEXT).includePastExpired).toBe(false);
  });
});
