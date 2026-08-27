// Unit coverage for the admin/ static-server config loader
// (docs/plans/plan-management-plane.md WP1 — this file did not exist
// before). Pure function reading process.env, so per
// docs/rules/rule-testing.md rule 1 this needs a unit test in the same
// change as the loader itself. Mirrors wiki.config.test.ts's structure.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAdminConfig } from "../config/admin.config.js";

describe("loadAdminConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to defaults when nothing is set", () => {
    for (const name of ["ADMIN_HTTP_PORT", "ADMIN_UI_ENABLED", "ADMIN_STATIC_DIR"]) {
      vi.stubEnv(name, undefined);
    }

    const config = loadAdminConfig();

    expect(config.port).toBeUndefined();
    expect(config.uiEnabled).toBe(true);
    expect(config.staticDir).toMatch(/packages[/\\]admin[/\\]dist$/);
  });

  it("parses every set ADMIN_* var to its typed value, own namespace only", () => {
    vi.stubEnv("ADMIN_HTTP_PORT", "3500");
    vi.stubEnv("ADMIN_UI_ENABLED", "true");
    vi.stubEnv("ADMIN_STATIC_DIR", "/tmp/custom-admin-dist");

    expect(loadAdminConfig()).toEqual({
      port: 3500,
      uiEnabled: true,
      staticDir: "/tmp/custom-admin-dist",
    });
  });

  it("treats an empty ADMIN_HTTP_PORT as unset — never port 0", () => {
    vi.stubEnv("ADMIN_HTTP_PORT", "");

    expect(loadAdminConfig().port).toBeUndefined();
  });

  it("fails fast with a clear error for a non-numeric ADMIN_HTTP_PORT", () => {
    vi.stubEnv("ADMIN_HTTP_PORT", "abc");

    expect(() => loadAdminConfig()).toThrow(/ADMIN_HTTP_PORT/);
  });

  describe("ADMIN_UI_ENABLED (D9 kill switch — only the literal 'false' disables)", () => {
    it('disables only when set to exactly "false"', () => {
      vi.stubEnv("ADMIN_UI_ENABLED", "false");

      expect(loadAdminConfig().uiEnabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable the UI", () => {
      vi.stubEnv("ADMIN_UI_ENABLED", "flase");

      expect(loadAdminConfig().uiEnabled).toBe(true);
    });

    it("stays enabled when unset", () => {
      vi.stubEnv("ADMIN_UI_ENABLED", undefined);

      expect(loadAdminConfig().uiEnabled).toBe(true);
    });
  });
});
