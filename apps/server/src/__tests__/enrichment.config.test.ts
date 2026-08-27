// Phase 0 — unit coverage for the enrichment config loader. Per
// docs/rules/rule-testing.md rule 1 ("new logic requires a unit test in the
// same change, no exceptions for small functions with a branch or
// invariant"), this pure env-reading function gets direct unit coverage
// asserting on its returned shape (rule 2: behavior/observable state, not
// implementation), including both branches of the `=== "true"` boolean-flag
// comparison so the equality check itself is exercised, not just its result.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadEnrichmentConfig } from "../config/enrichment.config.js";

describe("loadEnrichmentConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enables enrichment when ENRICHMENT_ENABLED is exactly 'true'", () => {
    vi.stubEnv("ENRICHMENT_ENABLED", "true");

    expect(loadEnrichmentConfig()).toEqual({ enabled: true });
  });

  it("disables enrichment when ENRICHMENT_ENABLED is unset", () => {
    vi.stubEnv("ENRICHMENT_ENABLED", undefined);

    expect(loadEnrichmentConfig()).toEqual({ enabled: false });
  });

  it("disables enrichment when ENRICHMENT_ENABLED is 'false'", () => {
    vi.stubEnv("ENRICHMENT_ENABLED", "false");

    expect(loadEnrichmentConfig()).toEqual({ enabled: false });
  });

  it("disables enrichment when ENRICHMENT_ENABLED is a non-'true' string", () => {
    vi.stubEnv("ENRICHMENT_ENABLED", "TRUE");

    expect(loadEnrichmentConfig()).toEqual({ enabled: false });
  });
});
