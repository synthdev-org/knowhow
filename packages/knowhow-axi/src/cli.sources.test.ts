import { describe, expect, it } from "vitest";

import { dispatch, type CliDeps } from "./cli.js";
import { SOURCES_HELP } from "./domain/help-text.js";

const nope = () => Promise.reject(new Error("not called"));
function deps(sources?: CliDeps["commands"]["sources"]): CliDeps {
  return {
    commands: { search: nope, fetch: nope, related: nope, setup: nope, ...(sources ? { sources } : {}) },
    mcpClient: () => ({ callTool: nope }),
    notes: { remember: nope, forget: nope, notes: nope, runtime: { notesClient: () => ({ request: nope }), readStdin: async () => "", readFile: () => "", gitHead: async () => undefined } },
    env: { KNOWHOW_MCP_URL: "https://mcp.example.com", KNOWHOW_API_KEY: "k" },
  };
}

describe("dispatch — sources", () => {
  it("routes 'sources' with the flags and render options, and no positional", async () => {
    let received: unknown;
    const out = await dispatch(["sources", "--json", "--timeout-ms", "5"], deps(async (d, o) => ((received = { config: d.config, o }), { exitCode: 0, stdout: "ok" })));
    expect(out).toEqual({ exitCode: 0, stdout: "ok" });
    expect(received).toMatchObject({ config: { flags: { timeoutMs: "5" } }, o: { json: true } });
  });

  it("rejects a positional argument as a usage error", async () => {
    const out = await dispatch(["sources", "extra"], deps(nope));
    expect(out.exitCode).toBe(64);
    expect(out.stderr).toContain("takes no arguments");
  });

  it("prints its own help", async () => {
    const out = await dispatch(["sources", "--help"], deps(nope));
    expect(out).toMatchObject({ exitCode: 0, stdout: SOURCES_HELP });
    expect(SOURCES_HELP).toContain("knowhow-axi sources");
  });
});
