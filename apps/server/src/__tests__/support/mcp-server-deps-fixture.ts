// Shared test-support fixture — NOT a test file (the vitest configs collect
// only `**/*.test.ts` / `**/*.integration.test.ts` / `**/*.e2e.test.ts`, so
// nothing under support/ is ever picked up as a suite).
//
// docs/plans/plan-axi-mcp-adaptation.md Phases 2/3 added three required
// fields to `McpServerDeps` (`compactFactContextEnabled`, `toonEncodingEnabled`,
// `toonEncoder`). Every e2e suite that constructs a real `McpServerDeps` wants
// the SAME pre-Phase-2/3-equivalent values (always-full fact_context, TOON
// available, the real `ToonEncoderPort`) — this was independently hand-copied,
// comment and all, into m2/m5/m6/m7/m8/m11's own `McpServerDeps` construction
// (code-review finding), so a future required-field addition to
// `McpServerDeps` meant editing six files identically instead of one, with
// drift risk if one copy was updated and another was missed.
import { toonEncoder } from "@knowhow/mcp-server";

export const TEST_TOON_MCP_DEPS = {
  compactFactContextEnabled: false,
  toonEncodingEnabled: true,
  toonEncoder,
};
