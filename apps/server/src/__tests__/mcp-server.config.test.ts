// Unit coverage for the mcp-server/ config loader — the Phase 0 stub's
// MCP_SERVER_PORT transport knob, Phase 2's
// MCP_COMPACT_FACT_CONTEXT_ENABLED kill switch
// (docs/plans/plan-axi-mcp-adaptation.md Phase 2; spec-axi.md R2.1-R2.4),
// and Phase 3's TOON_ENCODING_ENABLED kill switch (Phase 3 Step 5;
// spec-axi.md R1.1-R1.4). Pure function reading process.env, so per
// docs/rules/rule-testing.md rule 1 this needs a unit test in the same
// change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadMcpServerConfig } from "../config/mcp-server.config.js";

describe("loadMcpServerConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses MCP_SERVER_PORT to a number when set", () => {
    vi.stubEnv("MCP_SERVER_PORT", "3000");
    vi.stubEnv("MCP_COMPACT_FACT_CONTEXT_ENABLED", undefined);
    vi.stubEnv("TOON_ENCODING_ENABLED", undefined);

    expect(loadMcpServerConfig()).toEqual({ port: 3000, compactFactContextEnabled: false, toonEncodingEnabled: true, projectsResourceMinAccessLevel: "internal" });
  });

  it("falls back to undefined when MCP_SERVER_PORT is unset", () => {
    vi.stubEnv("MCP_SERVER_PORT", undefined);
    vi.stubEnv("MCP_COMPACT_FACT_CONTEXT_ENABLED", undefined);
    vi.stubEnv("TOON_ENCODING_ENABLED", undefined);

    expect(loadMcpServerConfig()).toEqual({ port: undefined, compactFactContextEnabled: false, toonEncodingEnabled: true, projectsResourceMinAccessLevel: "internal" });
  });

  it("treats an empty MCP_SERVER_PORT as unset — never port 0", () => {
    vi.stubEnv("MCP_SERVER_PORT", "");
    vi.stubEnv("MCP_COMPACT_FACT_CONTEXT_ENABLED", undefined);
    vi.stubEnv("TOON_ENCODING_ENABLED", undefined);

    expect(loadMcpServerConfig()).toEqual({ port: undefined, compactFactContextEnabled: false, toonEncodingEnabled: true, projectsResourceMinAccessLevel: "internal" });
  });

  it("fails fast with a clear error for a non-numeric MCP_SERVER_PORT", () => {
    vi.stubEnv("MCP_SERVER_PORT", "abc");

    expect(() => loadMcpServerConfig()).toThrow(/MCP_SERVER_PORT/);
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 — the default-**off**
  // `=== "true"` convention (Rollout & Release Safety: this requirement
  // changes existing callers' default output shape once enabled, so it
  // must default off until validated, same as IDENTITY_OAUTH_ENABLED).
  describe("compactFactContextEnabled (MCP_COMPACT_FACT_CONTEXT_ENABLED)", () => {
    it("defaults to false when MCP_COMPACT_FACT_CONTEXT_ENABLED is unset", () => {
      vi.stubEnv("MCP_COMPACT_FACT_CONTEXT_ENABLED", undefined);

      expect(loadMcpServerConfig().compactFactContextEnabled).toBe(false);
    });

    it("defaults to false for any value other than the literal string 'true' (typo-safe, defaults closed)", () => {
      vi.stubEnv("MCP_COMPACT_FACT_CONTEXT_ENABLED", "TRUE");

      expect(loadMcpServerConfig().compactFactContextEnabled).toBe(false);
    });

    it("is true only for the literal string 'true'", () => {
      vi.stubEnv("MCP_COMPACT_FACT_CONTEXT_ENABLED", "true");

      expect(loadMcpServerConfig().compactFactContextEnabled).toBe(true);
    });
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 5 — the default-**on**
  // `enabledUnlessLiterallyFalse` convention (TOON is already caller-opt-in
  // via response_format, so this is an emergency-off switch, not an
  // adoption gate — SAME convention SEARCH_RERANK_ENABLED uses).
  describe("toonEncodingEnabled (TOON_ENCODING_ENABLED)", () => {
    it("defaults to true when TOON_ENCODING_ENABLED is unset", () => {
      vi.stubEnv("TOON_ENCODING_ENABLED", undefined);

      expect(loadMcpServerConfig().toonEncodingEnabled).toBe(true);
    });

    it("defaults to true for any value other than the literal string 'false' (typo-safe, defaults open)", () => {
      vi.stubEnv("TOON_ENCODING_ENABLED", "FALSE");

      expect(loadMcpServerConfig().toonEncodingEnabled).toBe(true);
    });

    it("is false only for the literal string 'false'", () => {
      vi.stubEnv("TOON_ENCODING_ENABLED", "false");

      expect(loadMcpServerConfig().toonEncodingEnabled).toBe(false);
    });
  });
});

describe("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL (plan-rag-gaps Phase 3, Q7)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to internal, accepts each level, and rejects an unknown value instead of widening access", () => {
    expect(loadMcpServerConfig().projectsResourceMinAccessLevel).toBe("internal");
    vi.stubEnv("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL", "restricted");
    expect(loadMcpServerConfig().projectsResourceMinAccessLevel).toBe("restricted");
    vi.stubEnv("MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL", "everyone");
    expect(() => loadMcpServerConfig()).toThrow(/MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL/);
  });
});
