// Phase 0 — unit coverage for the tenancy config loader. Per
// docs/rules/rule-testing.md rule 1 ("new logic requires a unit test in the
// same change, no exceptions for small functions with a branch or
// invariant"), this pure env-reading function gets direct unit coverage
// asserting on its returned shape (rule 2: behavior/observable state, not
// implementation).

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadTenancyConfig } from "../config/tenancy.config.js";

describe("loadTenancyConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the configured default db url when TENANCY_DEFAULT_DB_URL is set", () => {
    vi.stubEnv("TENANCY_DEFAULT_DB_URL", "postgres://user:pass@host:5432/default");

    expect(loadTenancyConfig()).toEqual({
      defaultDbUrl: "postgres://user:pass@host:5432/default",
    });
  });

  it("returns an undefined default db url when TENANCY_DEFAULT_DB_URL is unset", () => {
    vi.stubEnv("TENANCY_DEFAULT_DB_URL", undefined);

    expect(loadTenancyConfig()).toEqual({
      defaultDbUrl: undefined,
    });
  });
});
