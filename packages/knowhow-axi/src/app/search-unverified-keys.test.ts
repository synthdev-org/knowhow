// docs/plans/plan-agent-notes.md Phase 4: knowhow-axi PARSING tolerates the new optional `unverified`/`origin` result keys
// (R20d). Rendering them in the default view is Phase 5's job (see the plan); this pins only that nothing breaks.
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import type { CallToolResult } from "../adapters/mcp-client.js";
import { execute, type SearchCommandDeps } from "./search-command.js";

const deps = (result: CallToolResult): SearchCommandDeps => ({
  mcpClient: () => ({ callTool: async () => result }),
  config: { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } },
});
const result: CallToolResult = {
  content: [],
  structuredContent: {
    results: [{ ref: "chunk:n1", content: "note", score: 0.9, fact_context: null, conflict_flag: null, content_truncated: false, content_full_length: 4, suggested_next: [], unverified: true, origin: "agent_note" }],
    next_cursor: null,
    has_more: false,
  },
};

describe("search command with the unverified/origin keys", () => {
  it("exits 0 and renders the row in the default view with the marking", async () => {
    const outcome = await execute({ query: "q" }, deps(result));
    expect(outcome.exitCode).toBe(0);
    const row = (decode(outcome.stdout!) as { results: Array<Record<string, unknown>> }).results[0]!;
    expect(row.ref).toBe("chunk:n1");
    expect(row).toMatchObject({ unverified: true, origin: "agent_note" });
  });

  it("keeps the keys untouched with --json and --full", async () => {
    expect((await execute({ query: "q" }, deps(result), { json: true })).stdout).toBe(JSON.stringify(result, null, 2));
    const full = await execute({ query: "q" }, deps(result), { full: true });
    expect((decode(full.stdout!) as { results: Array<Record<string, unknown>> }).results[0]).toMatchObject({ unverified: true, origin: "agent_note" });
  });
});
