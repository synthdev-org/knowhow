// plan-rag-gaps-2026-12.md Phase 2: wire validation of query_context.scope_mode and the strict scope caps (INV-S8, S11),
// and the mapping of search/'s StrictScopeError to INVALID_ARGUMENT. Hostile payloads, boundary values, tenant/access never
// read from the wire.
import { StrictScopeError } from "@knowhow/search";
import { describe, expect, it } from "vitest";

import { buildQueryContext } from "../domain/query-context.js";
import { McpToolError } from "../domain/errors.js";
import { handleSearchTool } from "./search-tool.js";

const identity = { tenantId: "tenant-1", accessLevel: "internal" as const };
const invalid = (fn: () => unknown, pattern: RegExp) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).code).toBe("INVALID_ARGUMENT");
    expect((error as McpToolError).message).toMatch(pattern);
    return;
  }
  throw new Error("expected INVALID_ARGUMENT");
};

describe("buildQueryContext scope_mode", () => {
  it("ignores scope_mode entirely for fetch/related, so a strict flag with no scopes cannot reject them", () => {
    const ctx = buildQueryContext(identity, { scope_mode: "strict", scopes: [] }, false);
    expect("scopeMode" in ctx).toBe(false);
    expect(() => buildQueryContext(identity, { scope_mode: "bogus" }, false)).not.toThrow();
  });

  it('accepts "strict" and carries it into the QueryContext with the effective scopes', () => {
    const ctx = buildQueryContext(identity, { scope_mode: "strict", scopes: ["project:a"] });
    expect(ctx.scopeMode).toBe("strict");
    expect(ctx.scopes).toEqual(["project:a"]);
  });

  it("leaves scopeMode absent (no key) when omitted or null, so non-strict contexts are unchanged", () => {
    expect("scopeMode" in buildQueryContext(identity, { scopes: ["project:a"] })).toBe(false);
    expect("scopeMode" in buildQueryContext(identity, { scope_mode: null, scopes: ["project:a"] })).toBe(false);
  });

  it.each(["loose", "STRICT", "", 1, true, {}, ["strict"]])("rejects the unknown scope_mode %j as INVALID_ARGUMENT", (value) => {
    invalid(() => buildQueryContext(identity, { scope_mode: value, scopes: ["project:a"] }), /scope_mode/);
  });

  it("strict uses the credential default when the wire sends no scopes (INV-S8), and an explicit list replaces it", () => {
    const principal = { ...identity, scopes: ["project:default"] };
    expect(buildQueryContext(principal, { scope_mode: "strict" }).scopes).toEqual(["project:default"]);
    expect(buildQueryContext(principal, { scope_mode: "strict", scopes: ["project:a"] }).scopes).toEqual(["project:a"]);
  });

  it("validates the credential default under strict, too (the effective set)", () => {
    invalid(() => buildQueryContext({ ...identity, scopes: Array.from({ length: 21 }, (_, i) => `project:${i}`) }, { scope_mode: "strict" }), /at most 20/);
  });

  it("strict scope caps: 20 entries and 100 characters pass, 21 entries and 101 characters are rejected", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `project:${i}`);
    expect(buildQueryContext(identity, { scope_mode: "strict", scopes: twenty }).scopes).toHaveLength(20);
    invalid(() => buildQueryContext(identity, { scope_mode: "strict", scopes: [...twenty, "project:x"] }), /at most 20/);
    expect(buildQueryContext(identity, { scope_mode: "strict", scopes: ["x".repeat(100)] }).scopes).toHaveLength(1);
    invalid(() => buildQueryContext(identity, { scope_mode: "strict", scopes: ["x".repeat(101)] }), /1-100 characters/);
  });

  it.each(["", "   ", " project:a", "project:a ", "a\nb", "a\u0000b", "a\u007fb", "tab\there"])("rejects the strict scope entry %j (blank or control character)", (tag) => {
    invalid(() => buildQueryContext(identity, { scope_mode: "strict", scopes: [tag] }), /non-blank, without surrounding whitespace or control characters/);
  });

  it("applies the caps only to strict requests: non-strict scopes behave exactly as before", () => {
    const many = Array.from({ length: 50 }, (_, i) => `project:${i}`);
    expect(buildQueryContext(identity, { scopes: many }).scopes).toHaveLength(50);
    expect(buildQueryContext(identity, { scopes: ["a\nb"] }).scopes).toEqual(["a\nb"]);
  });

  it("never reads tenant_id or access_level from the wire, strict or not", () => {
    const ctx = buildQueryContext(identity, { scope_mode: "strict", scopes: ["project:a"], tenant_id: "other", access_level: "confidential" });
    expect(ctx.tenantId).toBe("tenant-1");
    expect(ctx.accessLevel).toBe("internal");
  });

  it("leaves an explicit empty scopes list to search/ (which fails closed), without falling back to the default", () => {
    const ctx = buildQueryContext({ ...identity, scopes: ["project:default"] }, { scope_mode: "strict", scopes: [] });
    expect(ctx.scopes).toEqual([]);
  });
});

describe("handleSearchTool strict failures", () => {
  const throwing = (error: Error) => ({ execute: async () => { throw error; } }) as never;

  it("maps StrictScopeError to INVALID_ARGUMENT with its message", async () => {
    const error = new StrictScopeError("flag_off", "scope_mode 'strict' is unavailable: SEARCH_SCOPE_FEATURES_ENABLED is off");
    await expect(handleSearchTool({ query: "q", query_context: { scope_mode: "strict", scopes: ["project:a"] } }, identity, { compactFactContextEnabled: false, search: throwing(error) })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("SEARCH_SCOPE_FEATURES_ENABLED"),
    });
  });

  it("rejects a bad scope_mode before search/ is ever called", async () => {
    let called = false;
    const search = { execute: async () => { called = true; return {}; } } as never;
    await expect(handleSearchTool({ query: "q", query_context: { scope_mode: "nope" } }, identity, { compactFactContextEnabled: false, search })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(called).toBe(false);
  });
});

describe("handleSearchTool onStrictScopeRejected", () => {
  const search = { execute: async () => ({ results: [] }) } as never;
  const tooMany = Array.from({ length: 21 }, (_, i) => `project:${i}`);

  it("counts a strict request rejected at the wire, and still throws INVALID_ARGUMENT", async () => {
    let n = 0;
    await expect(handleSearchTool({ query: "q", query_context: { scope_mode: "strict", scopes: tooMany } }, identity, { search, compactFactContextEnabled: false, onStrictScopeRejected: () => void n++ })).rejects.toBeInstanceOf(McpToolError);
    expect(n).toBe(1);
  });

  it("does not count a bad scope_mode value or a non-strict request, and survives a throwing hook", async () => {
    let n = 0;
    const onStrictScopeRejected = () => void n++;
    await expect(handleSearchTool({ query: "q", query_context: { scope_mode: "bogus" } }, identity, { search, compactFactContextEnabled: false, onStrictScopeRejected })).rejects.toBeInstanceOf(McpToolError);
    expect(n).toBe(0);
    await expect(
      handleSearchTool({ query: "q", query_context: { scope_mode: "strict", scopes: tooMany } }, identity, { search, compactFactContextEnabled: false, onStrictScopeRejected: () => { throw new Error("meter"); } }),
    ).rejects.toBeInstanceOf(McpToolError);
  });
});
