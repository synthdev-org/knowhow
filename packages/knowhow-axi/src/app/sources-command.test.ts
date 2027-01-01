import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

import { AuthFailureError, type CallToolResult, type McpClientPort } from "../adapters/mcp-client.js";
import { execute, type SourcesCommandDeps } from "./sources-command.js";

const config: SourcesCommandDeps["config"] = { flags: { mcpUrl: "https://mcp.example.com" }, env: { KNOWHOW_API_KEY: "k" } };
const withClient = (client: McpClientPort): SourcesCommandDeps => ({ mcpClient: () => client, config });

const STRUCTURED = {
  projects_enabled: true,
  projects: [{ project: "billing", enabled: true, sources: [{ source: "code", label: "repo", documents: 0, sync_state: "never_synced", last_indexed_at: null, last_sync_at: null }] }],
  totals: { sources: 1, documents: 0 },
  truncated: false,
};
const ok = (structuredContent: unknown): CallToolResult => ({ content: [{ type: "text", text: "unused" }], structuredContent }) as CallToolResult;

describe("sources command", () => {
  it("calls knowhow_sources with no arguments and renders a summary line ahead of the tool's fields as TOON", async () => {
    const calls: unknown[][] = [];
    const out = await execute(withClient({ callTool: async (...a: unknown[]) => (calls.push(a), ok(STRUCTURED)) } as McpClientPort));
    expect(calls).toEqual([["knowhow_sources", {}]]);
    expect(out.exitCode).toBe(0);
    const decoded = decode(out.stdout!) as Record<string, unknown>;
    expect(decoded.summary).toBe("1 sources, 0 documents");
    expect(decoded.projects).toEqual(STRUCTURED.projects);
  });

  it("flags a truncated list in the summary", async () => {
    const out = await execute(withClient({ callTool: async () => ok({ ...STRUCTURED, truncated: true }) }));
    expect((decode(out.stdout!) as { summary: string }).summary).toContain("truncated");
  });

  it("prints the raw tool response with --json", async () => {
    const out = await execute(withClient({ callTool: async () => ok(STRUCTURED) }), { json: true });
    expect(JSON.parse(out.stdout!).structuredContent).toEqual(STRUCTURED);
  });

  it("exits with an auth failure and no stdout when the server rejects the credential", async () => {
    const out = await execute(withClient({ callTool: () => Promise.reject(new AuthFailureError("rejected")) }));
    expect(out.exitCode).toBe(11);
    expect(out.stdout).toBeUndefined();
  });

  it("exits 64 without calling the server when no MCP URL is configured", async () => {
    const out = await execute({ mcpClient: () => ({ callTool: () => Promise.reject(new Error("no call")) }), config: { flags: {}, env: { KNOWHOW_API_KEY: "k" } } });
    expect(out.exitCode).toBe(64);
  });
});
