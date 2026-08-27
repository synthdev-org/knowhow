// Unit coverage for the shared *_PORT env-var parser (docs/rules/
// rule-testing.md rule 1 — new logic, unit test in the same change). The
// behaviors under test: blank-or-unset yields undefined so each module's
// `?? DEFAULT_*_PORT` fallback in main.ts applies (a bare `Number("")` is 0,
// which would silently bind a random ephemeral port), and a present but
// invalid value fails fast with an error naming the variable instead of
// surfacing later as ERR_SOCKET_BAD_PORT inside listen().

import { describe, expect, it } from "vitest";

import { parseOptionalPort } from "../config/parse-port.js";

describe("parseOptionalPort", () => {
  it("returns undefined when the variable is unset, so the caller's default applies", () => {
    expect(parseOptionalPort("MARKETING_HTTP_PORT", undefined)).toBeUndefined();
  });

  it("returns undefined for an empty string — never port 0 / a random ephemeral bind", () => {
    expect(parseOptionalPort("MARKETING_HTTP_PORT", "")).toBeUndefined();
  });

  it("returns undefined for a whitespace-only value", () => {
    expect(parseOptionalPort("MARKETING_HTTP_PORT", "   ")).toBeUndefined();
  });

  it("parses a valid port string to its number", () => {
    expect(parseOptionalPort("MARKETING_HTTP_PORT", "3300")).toBe(3300);
  });

  it("throws a config error naming the variable for a non-numeric value", () => {
    expect(() => parseOptionalPort("MCP_SERVER_PORT", "abc")).toThrow(/MCP_SERVER_PORT.*"abc"/);
  });

  it("throws for a negative port", () => {
    expect(() => parseOptionalPort("WIKI_HTTP_PORT", "-1")).toThrow(/WIKI_HTTP_PORT/);
  });

  it("throws for a port above 65535", () => {
    expect(() => parseOptionalPort("WIKI_HTTP_PORT", "70000")).toThrow(/WIKI_HTTP_PORT/);
  });

  it("throws for port 0 — an explicit random ephemeral bind is never a valid server config", () => {
    expect(() => parseOptionalPort("MARKETING_HTTP_PORT", "0")).toThrow(/MARKETING_HTTP_PORT/);
  });

  it("throws for a non-integer numeric value", () => {
    expect(() => parseOptionalPort("MARKETING_HTTP_PORT", "3300.5")).toThrow(/MARKETING_HTTP_PORT/);
  });
});
