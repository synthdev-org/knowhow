// plan-rag-gaps-2026-12.md Phase 1 (A9): the renderer drops unknown keys, so scope_match and in_scope_count are pinned here,
// in the default view, --full and --json; with the keys absent the row is unchanged (INV-S1).
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import type { CallToolResult } from "../adapters/mcp-client.js";
import { execute, type SearchCommandDeps } from "./search-command.js";

const deps = (result: CallToolResult): SearchCommandDeps => ({
  mcpClient: () => ({ callTool: async () => result }),
  config: { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } },
});
const row = { ref: "chunk:a", content: "c", score: 0.9, fact_context: null, conflict_flag: null, content_truncated: false, content_full_length: 1, suggested_next: [] };
const withKeys: CallToolResult = { content: [], structuredContent: { results: [{ ...row, scope_match: "other" }], in_scope_count: 0, next_cursor: null, has_more: false } };
const without: CallToolResult = { content: [], structuredContent: { results: [row], next_cursor: null, has_more: false } };
type Out = { in_scope_count?: number; results: Array<Record<string, unknown>> };

describe("search command scope keys", () => {
  it("keeps scope_match per row and in_scope_count (including 0) in the default view and with --full", async () => {
    for (const options of [{}, { full: true }]) {
      const out = decode((await execute({ query: "q" }, deps(withKeys), options)).stdout!) as Out;
      expect(out.in_scope_count).toBe(0);
      expect(out.results[0]!.scope_match).toBe("other");
    }
  });

  it("emits neither key when the server sent none", async () => {
    const out = decode((await execute({ query: "q" }, deps(without))).stdout!) as Out;
    expect(out).not.toHaveProperty("in_scope_count");
    expect(out.results[0]).not.toHaveProperty("scope_match");
  });

  it("leaves --json untouched", async () => {
    expect((await execute({ query: "q" }, deps(withKeys), { json: true })).stdout).toBe(JSON.stringify(withKeys, null, 2));
  });
});

// plan-rag-gaps-2026-12.md Phase 4c (A9): the renderer drops unknown keys, so `evidence` is pinned here too.
describe("search command evidence key", () => {
  const withEvidence: CallToolResult = { content: [], structuredContent: { results: [row], evidence: { level: "none", reasons: ["below_floor"] }, next_cursor: null, has_more: false } };

  it("keeps evidence in the default view and with --full", async () => {
    for (const options of [{}, { full: true }]) {
      const out = decode((await execute({ query: "q" }, deps(withEvidence), options)).stdout!) as { evidence?: unknown };
      expect(out.evidence).toEqual({ level: "none", reasons: ["below_floor"] });
    }
  });

  it("emits no evidence key when the server sent none or a malformed one", async () => {
    expect(decode((await execute({ query: "q" }, deps(without))).stdout!)).not.toHaveProperty("evidence");
    const malformed: CallToolResult = { content: [], structuredContent: { results: [row], evidence: { level: 3 }, next_cursor: null, has_more: false } };
    expect(decode((await execute({ query: "q" }, deps(malformed))).stdout!)).not.toHaveProperty("evidence");
  });
});

// plan-rag-gaps-2026-12.md Phase 5 (A9): injection_suspected is pinned too; absent stays absent (INV-I5), --full and --json keep it.
describe("search command injection_suspected key", () => {
  const flagged: CallToolResult = { content: [], structuredContent: { results: [{ ...row, injection_suspected: true }, row], next_cursor: null, has_more: false } };

  it("keeps the flag on the flagged row only, in the default view and with --full", async () => {
    for (const options of [{}, { full: true }]) {
      const out = decode((await execute({ query: "q" }, deps(flagged), options)).stdout!) as Out;
      expect(out.results[0]!.injection_suspected).toBe(true);
      expect(out.results[1]).not.toHaveProperty("injection_suspected");
    }
  });

  it("does not render a non-true value as a flag", async () => {
    const odd: CallToolResult = { content: [], structuredContent: { results: [{ ...row, injection_suspected: "yes" }], next_cursor: null, has_more: false } };
    expect(decode((await execute({ query: "q" }, deps(odd))).stdout!)).toMatchObject({ results: [expect.not.objectContaining({ injection_suspected: expect.anything() })] });
  });
});
