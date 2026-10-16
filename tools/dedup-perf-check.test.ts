import { afterEach, describe, expect, it, vi } from "vitest";

import { assertPerfCheckSafe } from "./dedup-perf-check.js";

describe("assertPerfCheckSafe", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses when the required env is missing", () => {
    vi.stubEnv("POSTGRES_DB", "");
    expect(() => assertPerfCheckSafe()).toThrow(/POSTGRES_DB and POSTGRES_USER are required/);
    vi.stubEnv("POSTGRES_DB", "knowhow_test");
    vi.stubEnv("POSTGRES_USER", "");
    expect(() => assertPerfCheckSafe()).toThrow(/required/);
  });

  it("refuses the real dogfood database (rule 10)", () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "u");
    expect(() => assertPerfCheckSafe()).toThrow(/REFUSING TO RUN/);
  });

  it("passes for a scratch database", () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_test");
    vi.stubEnv("POSTGRES_USER", "u");
    expect(() => assertPerfCheckSafe()).not.toThrow();
  });
});
