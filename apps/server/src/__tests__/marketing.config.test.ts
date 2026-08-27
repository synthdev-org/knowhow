// Unit coverage for the marketing/ config loader (docs/adr/0002). Pure
// function reading process.env, so per docs/rules/rule-testing.md rule 1
// this needs a unit test in the same change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadMarketingConfig } from "../config/marketing.config.js";

describe("loadMarketingConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses MARKETING_HTTP_PORT to a number when set", () => {
    vi.stubEnv("MARKETING_HTTP_PORT", "3300");
    vi.stubEnv("MARKETING_STATIC_DIR", undefined);

    expect(loadMarketingConfig().port).toBe(3300);
  });

  it("falls back to undefined port when MARKETING_HTTP_PORT is unset", () => {
    vi.stubEnv("MARKETING_HTTP_PORT", undefined);

    expect(loadMarketingConfig().port).toBeUndefined();
  });

  it("treats an empty MARKETING_HTTP_PORT as unset — never port 0", () => {
    vi.stubEnv("MARKETING_HTTP_PORT", "");

    expect(loadMarketingConfig().port).toBeUndefined();
  });

  it("fails fast with a clear error for a non-numeric MARKETING_HTTP_PORT", () => {
    vi.stubEnv("MARKETING_HTTP_PORT", "abc");

    expect(() => loadMarketingConfig()).toThrow(/MARKETING_HTTP_PORT/);
  });

  it("uses MARKETING_STATIC_DIR when set, overriding the default", () => {
    vi.stubEnv("MARKETING_STATIC_DIR", "/custom/static/dir");

    expect(loadMarketingConfig().staticDir).toBe("/custom/static/dir");
  });

  it("falls back to a packages/marketing/out default when MARKETING_STATIC_DIR is unset", () => {
    vi.stubEnv("MARKETING_STATIC_DIR", undefined);

    expect(loadMarketingConfig().staticDir).toMatch(/packages[/\\]marketing[/\\]out$/);
  });
});
