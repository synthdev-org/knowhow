// plan-rag-gaps-2026-12.md: every new env var parses to its documented default, junk is handled as documented, and the
// expose-without-floor downgrade never fails startup. Complements search/mcp-server/identity.config.test.ts (new file: no edits to theirs).
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadIdentityConfig } from "../config/identity.config.js";
import { loadMcpServerConfig } from "../config/mcp-server.config.js";
import { buildSearchTuning, evidenceStartupMessages, loadSearchConfig } from "../config/search.config.js";

afterEach(() => vi.unstubAllEnvs());

describe("rag-gaps env defaults with nothing set", () => {
  it("documented defaults", () => {
    for (const name of [
      "SEARCH_SCOPE_FEATURES_ENABLED",
      "SEARCH_EVIDENCE_MODE",
      "SEARCH_EVIDENCE_FLOOR",
      "SEARCH_INJECTION_ANNOTATION_ENABLED",
      "MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL",
      "IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED",
    ]) vi.stubEnv(name, undefined);
    const search = loadSearchConfig();
    expect(search.scopeFeaturesEnabled).toBe(true);
    expect(search.evidenceMode).toBe("off");
    expect(search.evidenceFloor).toBeUndefined();
    expect(search.injectionAnnotationEnabled).toBe(false);
    expect(loadMcpServerConfig().projectsResourceMinAccessLevel).toBe("internal");
    expect(loadIdentityConfig().credentialDefaultScopesEnabled).toBe(true);
  });
});

describe("SEARCH_EVIDENCE_MODE / SEARCH_EVIDENCE_FLOOR edge values", () => {
  it.each([["", "off"], ["  ", "off"], [" observe ", "observe"]])("mode %j parses as %s", (raw, expected) => {
    vi.stubEnv("SEARCH_EVIDENCE_MODE", raw);
    expect(loadSearchConfig().evidenceMode).toBe(expected);
  });

  it.each(["Expose", "ON", "true", "1"])("rejects mode %j (case-sensitive, no aliases)", (raw) => {
    vi.stubEnv("SEARCH_EVIDENCE_MODE", raw);
    expect(() => loadSearchConfig()).toThrow(/SEARCH_EVIDENCE_MODE/);
  });

  it.each(["abc", "NaN", "0.4x"])("rejects a non-numeric floor %j at load time naming the variable", (raw) => {
    vi.stubEnv("SEARCH_EVIDENCE_FLOOR", raw);
    expect(() => loadSearchConfig()).toThrow(/SEARCH_EVIDENCE_FLOOR/);
  });

  it("a blank floor is unset, so expose downgrades to observe and logs an error but never throws (INV-E1)", () => {
    vi.stubEnv("SEARCH_EVIDENCE_MODE", "expose");
    vi.stubEnv("SEARCH_EVIDENCE_FLOOR", "  ");
    const config = loadSearchConfig();
    expect(config.evidenceFloor).toBeUndefined();
    expect(buildSearchTuning(config).evidenceMode).toBe("observe");
    expect(evidenceStartupMessages(config, false).error).toMatch(/SEARCH_EVIDENCE_FLOOR/);
  });

  it("the downgrade applies only to expose: off and observe without a floor produce no startup error", () => {
    for (const mode of ["off", "observe"]) {
      vi.stubEnv("SEARCH_EVIDENCE_MODE", mode);
      vi.stubEnv("SEARCH_EVIDENCE_FLOOR", undefined);
      const config = loadSearchConfig();
      expect(buildSearchTuning(config).evidenceMode).toBe(mode);
      expect(evidenceStartupMessages(config, false).error).toBeUndefined();
    }
  });
});

describe("switch parsing", () => {
  it.each(["False", "0", "no", ""])("SEARCH_SCOPE_FEATURES_ENABLED=%j stays ON (only the literal 'false' disables)", (raw) => {
    vi.stubEnv("SEARCH_SCOPE_FEATURES_ENABLED", raw);
    expect(loadSearchConfig().scopeFeaturesEnabled).toBe(true);
  });

  it.each(["Internal", "INTERNAL", " internal", "admin"])("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL=%j is a startup error, never a silent default", (raw) => {
    vi.stubEnv("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL", raw);
    expect(() => loadMcpServerConfig()).toThrow(/MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL/);
  });

  it("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL blank is the default, each valid level parses", () => {
    vi.stubEnv("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL", "");
    expect(loadMcpServerConfig().projectsResourceMinAccessLevel).toBe("internal");
    for (const level of ["public", "internal", "restricted", "confidential"] as const) {
      vi.stubEnv("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL", level);
      expect(loadMcpServerConfig().projectsResourceMinAccessLevel).toBe(level);
    }
  });
});
