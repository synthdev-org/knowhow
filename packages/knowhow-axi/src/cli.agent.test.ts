import { describe, expect, it } from "vitest";

import { dispatch, type CliDeps } from "./cli.js";
import { HOOK_HELP, INSTALL_HELP, TOP_LEVEL_HELP } from "./domain/help-text.js";

function deps(agent: CliDeps["agent"]): CliDeps {
  const nope = () => Promise.reject(new Error("not called"));
  return {
    commands: { search: nope, fetch: nope, related: nope, setup: nope },
    mcpClient: () => ({ callTool: nope }),
    agent,
    notes: { remember: nope, forget: nope, notes: nope, runtime: { notesClient: () => ({ request: nope }), readStdin: async () => "", readFile: () => "", gitHead: async () => undefined } },
    env: {},
  };
}

describe("dispatch — install/uninstall/status", () => {
  it("routes the action, agent and flags", async () => {
    let seen: unknown;
    const d = deps({ install: async (...a) => ((seen = a), { exitCode: 0, stdout: "ok" }), hook: () => Promise.reject(new Error("no")) });
    const res = await dispatch(["uninstall", "claude-code", "--skills-url", "https://s", "--skill-file", "/f", "--mcp-url", "https://m"], d);
    expect(res).toEqual({ exitCode: 0, stdout: "ok" });
    expect(seen).toEqual(["uninstall", "claude-code", { mcpUrl: "https://m", skillsUrl: "https://s", skillFile: "/f" }]);
  });

  it("needs an agent argument (exit 64) and shows help", async () => {
    expect((await dispatch(["install"], deps(undefined))).exitCode).toBe(64);
    expect((await dispatch(["install", "--help"], deps(undefined))).stdout).toBe(INSTALL_HELP);
  });

  it("lists the new commands in top-level help", () => {
    expect(TOP_LEVEL_HELP).toContain("install|uninstall|status <agent>");
    expect(TOP_LEVEL_HELP).toContain("hook session-start");
  });
});

describe("dispatch — hook is fail-open", () => {
  const ok = { install: () => Promise.reject(new Error("no")), hook: async () => ({ exitCode: 0, stdout: "ctx" }) };

  it("routes session-start", async () => {
    expect(await dispatch(["hook", "session-start"], deps(ok))).toEqual({ exitCode: 0, stdout: "ctx" });
  });

  it.each([[["hook"]], [["hook", "bogus"]]])("usage error %j still exits 0 silently", async (argv) => {
    expect(await dispatch(argv, deps(ok))).toEqual({ exitCode: 0 });
  });

  it("a throwing hook still exits 0 silently", async () => {
    const d = deps({ ...ok, hook: () => Promise.reject(new Error("boom")) });
    expect(await dispatch(["hook", "session-start"], d)).toEqual({ exitCode: 0 });
  });

  it("serves --help", async () => {
    expect((await dispatch(["hook", "--help"], deps(ok))).stdout).toBe(HOOK_HELP);
  });
});

describe("dispatch — hook events and --save-nudge", () => {
  it.each(["session-start", "user-prompt", "stop"])("routes hook %s", async (event) => {
    let seen: unknown;
    const d = deps({ install: () => Promise.reject(new Error("no")), hook: async (e) => ((seen = e), { exitCode: 0 }) });
    await dispatch(["hook", event], d);
    expect(seen).toBe(event);
  });

  it("passes --save-nudge through to install", async () => {
    let seen: unknown;
    const d = deps({ install: async (...a) => ((seen = a), { exitCode: 0 }), hook: () => Promise.reject(new Error("no")) });
    await dispatch(["install", "claude-code", "--save-nudge"], d);
    expect(seen).toEqual(["install", "claude-code", { saveNudge: true }]);
  });
});
