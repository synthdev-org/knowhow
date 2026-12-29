import { describe, expect, it } from "vitest";

import type { AgentFs } from "../../adapters/agent-fs.js";
import type { ClaudeCli } from "../../adapters/claude-cli.js";
import { execute, type InstallCommandDeps } from "../install-command.js";
import { OPENCODE_PLUGIN } from "../../domain/opencode-plugin.js";
import { buildTargets } from "./index.js";

const KEY = "sk-super-secret";
const URL_ = "https://kh.example.com/mcp";
const CURSOR = "/h/.cursor/mcp.json";
const OPENCODE = "/h/.config/opencode/opencode.json";

function world(opts: { files?: Record<string, string>; dirs?: string[]; codex?: boolean; opencode?: boolean; claude?: boolean } = {}) {
  const files = new Map(Object.entries(opts.files ?? {}));
  const dirs = new Set(opts.dirs ?? []);
  const fs: AgentFs = {
    read: (f) => files.get(f),
    write: (f, c) => void files.set(f, c),
    exists: (p) => files.has(p) || dirs.has(p),
    remove: (f) => void files.delete(f),
    rmdirIfEmpty: () => undefined,
  };
  let codexEntry: { url: string; env: string } | undefined;
  const codexCalls: string[][] = [];
  const codex: ClaudeCli = {
    async run(args) {
      if (opts.codex === false) return undefined;
      codexCalls.push(args);
      if (args[0] === "--version") return { ok: true, stdout: "codex" };
      if (args[1] === "get") return codexEntry ? { ok: true, stdout: JSON.stringify({ transport: { url: codexEntry.url, bearer_token_env_var: codexEntry.env } }) } : { ok: false, stdout: "" };
      if (args[1] === "add") codexEntry = { url: args[args.indexOf("--url") + 1] as string, env: args[args.indexOf("--bearer-token-env-var") + 1] as string };
      if (args[1] === "remove") codexEntry = undefined;
      return { ok: true, stdout: "" };
    },
  };
  const opencode: ClaudeCli = { run: async () => (opts.opencode ? { ok: true, stdout: "" } : undefined) };
  const claude: ClaudeCli = { run: async () => (opts.claude ? { ok: false, stdout: "" } : undefined) };
  const deps: InstallCommandDeps = {
    home: "/h",
    fs,
    claude,
    skill: async () => undefined,
    config: { flags: {}, env: { KNOWHOW_MCP_URL: URL_, KNOWHOW_API_KEY: KEY } },
    targets: buildTargets({ home: "/h", fs, codex, opencode }),
  };
  return { deps, files, codexCalls, codexEntry: () => codexEntry };
}

const run = (agent: string, action: "install" | "uninstall" | "status" = "install") => ({ action, agent });

describe("cursor and opencode (json merge)", () => {
  it.each([
    ["cursor", CURSOR, ["mcpServers"], "${env:KNOWHOW_API_KEY}"],
    ["opencode", OPENCODE, ["mcp", "servers"], "{env:KNOWHOW_API_KEY}"],
  ])("%s: merges next to foreign servers, stays idempotent, uninstalls only its own entry", async (agent, file, keyPath, ref) => {
    const foreign = keyPath.reduceRight<object>((acc, k) => ({ [k]: acc }), { other: { url: "x" } });
    const w = world({ files: { [file]: JSON.stringify({ theme: "dark", ...foreign }) } });
    const res = await execute(run(agent), w.deps);
    expect(res.exitCode).toBe(0);
    const text = w.files.get(file)!;
    expect(text).toContain(ref);
    expect(text).not.toContain(KEY);
    const map = keyPath.reduce<any>((o, k) => o[k], JSON.parse(text));
    expect(map.other).toEqual({ url: "x" });
    expect(map.knowhow.url).toBe(URL_);
    expect(JSON.parse(text).theme).toBe("dark");

    expect((await execute(run(agent), w.deps)).stdout).toContain("unchanged");
    expect((await execute(run(agent, "status"), w.deps)).stdout).toContain("installed");

    await execute(run(agent, "uninstall"), w.deps);
    const after = JSON.parse(w.files.get(file)!);
    expect(keyPath.reduce<any>((o, k) => o[k], after)).toEqual({ other: { url: "x" } });
    expect(after.theme).toBe("dark");
  });

  it("removes containers it emptied, and creates the file when absent", async () => {
    const w = world();
    await execute(run("opencode"), w.deps);
    await execute(run("opencode", "uninstall"), w.deps);
    expect(JSON.parse(w.files.get(OPENCODE)!)).toEqual({});
  });

  it("leaves a parent that was already empty before install alone, and drops one our removal emptied", async () => {
    const pre = world({ files: { [CURSOR]: JSON.stringify({ mcpServers: {} }) } });
    await execute(run("cursor", "uninstall"), pre.deps);
    expect(JSON.parse(pre.files.get(CURSOR)!)).toEqual({ mcpServers: {} });
    await execute(run("cursor"), pre.deps);
    await execute(run("cursor", "uninstall"), pre.deps);
    expect(JSON.parse(pre.files.get(CURSOR)!)).toEqual({});
  });

  it("refuses an unparseable config without touching it", async () => {
    const w = world({ files: { [CURSOR]: "{ // comment\n}" } });
    const res = await execute(run("cursor"), w.deps);
    expect(res.exitCode).not.toBe(0);
    expect(w.files.get(CURSOR)).toBe("{ // comment\n}");
  });
});

describe("opencode plugin file", () => {
  const PLUGIN = "/h/.config/opencode/plugins/knowhow-axi.js";
  it("installs idempotently, uninstall removes only it, foreign file refused", async () => {
    const w = world({ files: { "/h/.config/opencode/plugins/other.js": "x" } });
    await execute(run("opencode"), w.deps);
    expect(w.files.get(PLUGIN)).toBe(OPENCODE_PLUGIN);
    expect((await execute(run("opencode"), w.deps)).stdout).toContain("plugin: unchanged");
    expect((await execute(run("opencode", "status"), w.deps)).stdout).toContain("plugin: installed");
    await execute(run("opencode", "uninstall"), w.deps);
    expect(w.files.has(PLUGIN)).toBe(false);
    expect(w.files.get("/h/.config/opencode/plugins/other.js")).toBe("x");

    const foreign = world({ files: { [PLUGIN]: "// mine\n" } });
    const res = await execute(run("opencode"), foreign.deps);
    expect(res.exitCode).not.toBe(0);
    expect(foreign.files.get(PLUGIN)).toBe("// mine\n");
    await execute(run("opencode", "uninstall"), foreign.deps);
    expect(foreign.files.get(PLUGIN)).toBe("// mine\n");
  });
});

describe("codex (via its own cli)", () => {
  it("adds with a bearer env var, never the key, and is idempotent", async () => {
    const w = world({ files: { "/h/.codex/config.toml": "model = 'x'\n" } });
    expect((await execute(run("codex"), w.deps)).exitCode).toBe(0);
    expect(w.codexEntry()).toEqual({ url: URL_, env: "KNOWHOW_API_KEY" });
    expect(JSON.stringify(w.codexCalls)).not.toContain(KEY);
    expect(w.files.get("/h/.codex/config.toml.knowhow-backup")).toBe("model = 'x'\n");
    expect((await execute(run("codex"), w.deps)).stdout).toContain("unchanged");
    await execute(run("codex", "uninstall"), w.deps);
    expect(w.codexEntry()).toBeUndefined();
  });

  it("reports a manual command when codex is missing", async () => {
    const w = world({ codex: false });
    expect((await execute(run("codex"), w.deps)).stdout).toContain("codex mcp add knowhow");
  });
});

describe("install all", () => {
  it("installs only into detected agents", async () => {
    const w = world({ dirs: ["/h/.cursor"], codex: true, claude: false });
    const res = await execute(run("all"), w.deps);
    expect(res.stdout).toContain("cursor: mcp: added");
    expect(res.stdout).toContain("codex: mcp: added");
    expect(res.stdout).not.toContain("opencode");
    expect(res.stdout).not.toContain("claude-code");
    expect(w.files.has(OPENCODE)).toBe(false);
  });

  it("says so when nothing is found", async () => {
    const res = await execute(run("all"), world({ codex: false }).deps);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("no supported agent found");
  });

  it("rejects an unknown agent", async () => {
    const res = await execute(run("emacs"), world().deps);
    expect(res.stderr).toContain("supported: claude-code, cursor, codex, opencode, all");
  });
});

describe("hooks and instruction blocks", () => {
  const CURSOR_HOOKS = "/h/.cursor/hooks.json";
  const CODEX_HOOKS = "/h/.codex/hooks.json";
  const CODEX_AGENTS = "/h/.codex/AGENTS.md";
  const OC_AGENTS = "/h/.config/opencode/AGENTS.md";

  it("cursor: adds the sessionStart hook beside foreign ones and removes only its own", async () => {
    const foreign = { version: 1, hooks: { sessionStart: [{ command: "mine" }] } };
    const w = world({ files: { [CURSOR_HOOKS]: JSON.stringify(foreign) } });
    await execute(run("cursor"), w.deps);
    expect(JSON.parse(w.files.get(CURSOR_HOOKS)!).hooks.sessionStart).toHaveLength(2);
    expect((await execute(run("cursor"), w.deps)).stdout).toContain("hook: unchanged");
    expect((await execute(run("cursor", "status"), w.deps)).stdout).toContain("hook: installed");
    await execute(run("cursor", "uninstall"), w.deps);
    expect(JSON.parse(w.files.get(CURSOR_HOOKS)!)).toEqual(foreign);
  });

  it("codex: hooks.json and AGENTS.md block keep foreign content and survive uninstall", async () => {
    const hooks = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "bash herdr.sh", timeout: 10 }] }] } };
    const w = world({ files: { [CODEX_HOOKS]: JSON.stringify(hooks), [CODEX_AGENTS]: "@RTK.md\n" } });
    const res = await execute(run("codex"), w.deps);
    expect(res.stdout).toContain("/hooks");
    const text = w.files.get(CODEX_HOOKS)!;
    expect(text).toContain("knowhow-axi hook user-prompt");
    expect(text).toContain("bash herdr.sh");
    expect(w.files.get(CODEX_AGENTS)).toContain("knowhow-axi search");
    expect((await execute(run("codex"), w.deps)).stdout).not.toContain("added");
    expect((await execute(run("codex", "status"), w.deps)).stdout).toContain("instructions: installed");
    await execute(run("codex", "uninstall"), w.deps);
    expect(JSON.parse(w.files.get(CODEX_HOOKS)!)).toEqual(hooks);
    expect(w.files.get(CODEX_AGENTS)).toBe("@RTK.md\n");
  });

  it("codex: the Stop save-nudge is opt-in, reported, and uninstall removes it; trust note is printed", async () => {
    const w = world();
    expect((await execute(run("codex"), w.deps)).stdout).not.toContain("save-nudge");
    expect(w.files.get(CODEX_HOOKS)).not.toContain("hook stop");
    const res = await execute({ ...run("codex"), saveNudge: true }, w.deps);
    expect(res.stdout).toContain("save-nudge: Stop added");
    expect(res.stdout).toContain("run /hooks to review and trust");
    expect(JSON.parse(w.files.get(CODEX_HOOKS)!).hooks.Stop[0].hooks[0].command).toBe("knowhow-axi hook stop");
    expect((await execute(run("codex", "status"), w.deps)).stdout).toContain("save-nudge: installed");
    await execute(run("codex", "uninstall"), w.deps);
    expect(w.files.has(CODEX_HOOKS)).toBe(false);
  });

  it("codex: --capture is opt-in, installs the capture Stop hook, and uninstall removes it", async () => {
    const w = world();
    await execute(run("codex"), w.deps);
    expect(w.files.get(CODEX_HOOKS)).not.toContain("capture-stop");
    const res = await execute({ ...run("codex"), capture: true }, w.deps);
    expect(res.stdout).toContain("capture: Stop added");
    expect(JSON.parse(w.files.get(CODEX_HOOKS)!).hooks.Stop[0].hooks[0].command).toBe("knowhow-axi hook capture-stop");
    expect((await execute({ ...run("codex"), capture: true }, w.deps)).stdout).toContain("capture: unchanged");
    await execute(run("codex", "uninstall"), w.deps);
    expect(w.files.has(CODEX_HOOKS)).toBe(false);
  });

  it("codex: warns, and never edits, when AGENTS.override.md hides AGENTS.md", async () => {
    const w = world({ files: { "/h/.codex/AGENTS.override.md": "mine\n" } });
    expect((await execute(run("codex"), w.deps)).stdout).toContain("WARNING: /h/.codex/AGENTS.override.md");
    expect((await execute(run("codex", "status"), w.deps)).stdout).toContain("AGENTS.override.md");
    expect(w.files.get("/h/.codex/AGENTS.override.md")).toBe("mine\n");
  });

  it("cursor: warns when Claude Code's SessionStart hook is present (third-party hooks double fire)", async () => {
    const claude = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "knowhow-axi hook session-start" }] }] } };
    const w = world({ files: { "/h/.claude/settings.json": JSON.stringify(claude) } });
    expect((await execute(run("cursor"), w.deps)).stdout).toContain("recall can run twice");
    expect((await execute(run("cursor", "status"), w.deps)).stdout).toContain("recall can run twice");
    expect((await execute(run("cursor"), world().deps)).stdout).not.toContain("twice");
  });

  it("opencode: manages a block in the global AGENTS.md and deletes a file it created", async () => {
    const w = world();
    await execute(run("opencode"), w.deps);
    expect(w.files.get(OC_AGENTS)).toContain("knowhow-axi:begin");
    await execute(run("opencode", "uninstall"), w.deps);
    expect(w.files.has(OC_AGENTS)).toBe(false);
  });

  it("a malformed hooks.json is reported and left untouched while the rest still installs", async () => {
    const w = world({ files: { [CODEX_HOOKS]: "{ nope" } });
    const res = await execute(run("codex"), w.deps);
    expect(res.exitCode).not.toBe(0);
    expect(w.files.get(CODEX_HOOKS)).toBe("{ nope");
    expect(w.files.get(CODEX_AGENTS)).toContain("knowhow-axi:begin");
  });
});
