import { describe, expect, it } from "vitest";

import type { AgentFs } from "../adapters/agent-fs.js";
import type { ClaudeCli, ClaudeCliResult } from "../adapters/claude-cli.js";
import { HOOK_COMMAND } from "../domain/agent-settings.js";
import type { AgentTarget } from "./agents/port.js";
import { exitCodeFor } from "../domain/exit-codes.js";
import { execute, type InstallCommandDeps } from "./install-command.js";

const KEY = "sk-super-secret";
const SKILL = "---\nname: knowhow\n---\nbody\n";
const SETTINGS = "/h/.claude/settings.json";
const SKILL_FILE = "/h/.claude/skills/knowhow/SKILL.md";

function world(opts: { claude?: boolean; mcp?: string; skill?: string | undefined; files?: Record<string, string> } = {}) {
  const files = new Map(Object.entries(opts.files ?? {}));
  const calls: string[][] = [];
  let mcp = opts.mcp;
  const fs: AgentFs = {
    read: (f) => files.get(f),
    write: (f, c) => void files.set(f, c),
    exists: (p) => files.has(p),
    remove: (f) => void files.delete(f),
    rmdirIfEmpty: () => undefined,
  };
  const claude: ClaudeCli = {
    async run(args): Promise<ClaudeCliResult | undefined> {
      if (opts.claude === false) return undefined;
      calls.push(args);
      if (args[1] === "get") return mcp === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: `URL: ${mcp}` };
      if (args[1] === "add") mcp = args[args.indexOf("knowhow") + 1];
      if (args[1] === "remove") mcp = undefined;
      return { ok: true, stdout: "" };
    },
  };
  const deps: InstallCommandDeps = {
    home: "/h",
    fs,
    claude,
    skill: async () => ("skill" in opts ? opts.skill : SKILL),
    config: { flags: {}, env: { KNOWHOW_MCP_URL: "https://kh.example.com/mcp", KNOWHOW_API_KEY: KEY } },
  };
  return { deps, files, calls };
}

const install = { action: "install", agent: "claude-code" } as const;

describe("install", () => {
  it("registers mcp, writes the skill, merges the hook, and never prints or passes the key", async () => {
    const w = world({ files: { [SETTINGS]: JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other" }] }] } }) } });
    const res = await execute(install, w.deps);
    expect(res.exitCode).toBe(0);
    expect(w.files.get(SKILL_FILE)).toBe(SKILL);
    const settings = JSON.parse(w.files.get(SETTINGS)!);
    expect(JSON.stringify(settings)).toContain("other");
    expect(JSON.stringify(settings)).toContain(HOOK_COMMAND);
    expect(JSON.stringify(w.calls)).not.toContain(KEY);
    expect(JSON.stringify(w.calls)).toContain("${KNOWHOW_API_KEY}");
    expect(`${res.stdout}${res.stderr}`).not.toContain(KEY);
  });

  it("is a no-op the second time", async () => {
    const w = world();
    await execute(install, w.deps);
    w.calls.length = 0;
    const res = await execute(install, w.deps);
    expect(res.stdout).toBe("mcp: unchanged\nskill: unchanged\nhook: unchanged\nprompt-hook: unchanged");
    expect(w.calls.every((c) => c[1] === "get")).toBe(true);
  });

  it("replaces an mcp entry pointing at a different url", async () => {
    const w = world({ mcp: "https://old.example.com/mcp" });
    const res = await execute(install, w.deps);
    expect(res.stdout).toContain("mcp: updated");
    expect(w.calls.map((c) => c[1])).toEqual(["get", "remove", "add"]);
  });

  it("without claude, skips mcp with a manual command but still does the rest, key redacted", async () => {
    const w = world({ claude: false });
    const res = await execute(install, w.deps);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("claude mcp add");
    expect(res.stdout).not.toContain(KEY);
    expect(w.files.has(SKILL_FILE)).toBe(true);
    expect(w.files.has(SETTINGS)).toBe(true);
  });

  it("a missing skill source does not abort the other steps", async () => {
    const w = world({ skill: undefined });
    const res = await execute(install, w.deps);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("skill: skipped");
    expect(w.files.has(SETTINGS)).toBe(true);
  });

  it("refuses a SKILL.md that is not knowhow's", async () => {
    expect((await execute(install, world({ skill: "# other" }).deps)).stdout).toContain("skill: skipped");
  });

  it("refuses invalid settings.json and leaves it untouched", async () => {
    const w = world({ files: { [SETTINGS]: "{ // comment" } });
    const res = await execute(install, w.deps);
    expect(res.exitCode).toBe(64);
    expect(w.files.get(SETTINGS)).toBe("{ // comment");
  });

  it("maps missing credentials to an auth exit code without touching anything", async () => {
    const w = world();
    w.deps.config.env = { KNOWHOW_MCP_URL: "https://kh.example.com/mcp" };
    const res = await execute(install, w.deps);
    expect(res.exitCode).toBe(11);
    expect(w.files.size).toBe(0);
  });

  it("rejects an unsupported agent", async () => {
    expect((await execute({ action: "install", agent: "cursor" }, world().deps)).exitCode).toBe(64);
  });
});

describe("install hooks", () => {
  const events = (w: ReturnType<typeof world>) => Object.keys((JSON.parse(w.files.get(SETTINGS)!) as { hooks: object }).hooks).sort();

  it("adds SessionStart and UserPromptSubmit but no Stop hook by default", async () => {
    const w = world();
    await execute(install, w.deps);
    expect(events(w)).toEqual(["SessionStart", "UserPromptSubmit"]);
  });

  it("--save-nudge adds the Stop hook, idempotently, keeping a foreign Stop hook", async () => {
    const foreign = { hooks: [{ type: "command", command: "other" }] };
    const w = world({ files: { [SETTINGS]: JSON.stringify({ hooks: { Stop: [foreign] } }) } });
    const args = { ...install, saveNudge: true };
    const first = await execute(args, w.deps);
    expect(first.stdout).toContain("save-nudge: Stop added");
    expect(events(w)).toEqual(["SessionStart", "Stop", "UserPromptSubmit"]);
    expect(JSON.parse(w.files.get(SETTINGS)!).hooks.Stop[0]).toEqual(foreign);
    expect((await execute(args, w.deps)).stdout).toContain("save-nudge: unchanged");
  });

  it("uninstall removes all three hooks and leaves foreign ones", async () => {
    const w = world();
    await execute({ ...install, saveNudge: true }, w.deps);
    const s = JSON.parse(w.files.get(SETTINGS)!);
    s.hooks.Stop.unshift({ hooks: [{ type: "command", command: "other" }] });
    w.files.set(SETTINGS, JSON.stringify(s));
    const res = await execute({ action: "uninstall", agent: "claude-code" }, w.deps);
    expect(res.stdout).toContain("save-nudge: removed");
    expect(JSON.parse(w.files.get(SETTINGS)!)).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }] } });
  });
});

describe("uninstall", () => {
  it("removes only knowhow's own entries", async () => {
    const w = world();
    await execute(install, w.deps);
    const settings = JSON.parse(w.files.get(SETTINGS)!);
    settings.hooks.SessionStart.unshift({ hooks: [{ type: "command", command: "other" }] });
    w.files.set(SETTINGS, JSON.stringify(settings));
    const res = await execute({ action: "uninstall", agent: "claude-code" }, w.deps);
    expect(res.exitCode).toBe(0);
    expect(w.files.has(SKILL_FILE)).toBe(false);
    expect(w.files.get(SETTINGS)).not.toContain(HOOK_COMMAND);
    expect(w.files.get(SETTINGS)).toContain("other");
    expect(w.calls.at(-1)).toEqual(["mcp", "remove", "knowhow", "--scope", "user"]);
  });

  it("leaves a foreign SKILL.md alone and reports nothing installed on a clean machine", async () => {
    const w = world({ files: { [SKILL_FILE]: "# mine" } });
    const res = await execute({ action: "uninstall", agent: "claude-code" }, w.deps);
    expect(res.stdout).toBe("mcp: not installed\nskill: left alone (not knowhow's SKILL.md)\nhook: not installed\nprompt-hook: not installed\nsave-nudge: not installed\ncapture: not installed");
    expect(w.files.get(SKILL_FILE)).toBe("# mine");
  });
});

describe("status", () => {
  it("reports missing, then installed", async () => {
    const w = world();
    const args = { action: "status", agent: "claude-code" } as const;
    expect((await execute(args, w.deps)).stdout).toBe("mcp: missing\nskill: missing\nhook: missing\nprompt-hook: missing\nsave-nudge: missing\ncapture: missing");
    await execute(install, w.deps);
    expect((await execute(args, w.deps)).stdout).toBe("mcp: installed\nskill: installed\nhook: installed\nprompt-hook: installed\nsave-nudge: missing\ncapture: missing");
  });

  it("says unknown without claude", async () => {
    expect((await execute({ action: "status", agent: "claude-code" }, world({ claude: false }).deps)).stdout).toContain("mcp: unknown");
  });
});

describe("agent all: one malformed config does not stop the others", () => {
  const okTarget: AgentTarget = {
    id: "cursor",
    detect: async () => true,
    install: async () => ({ lines: ["mcp: added"] }),
    uninstall: async () => ({ lines: ["mcp: removed"] }),
    status: async () => ({ lines: ["mcp: installed"] }),
  };
  it.each(["install", "uninstall", "status"] as const)("%s: reports the broken agent as skipped with exit 2 and still runs the rest", async (action) => {
    const w = world({ files: { [SETTINGS]: "{not json" } });
    const res = await execute({ action, agent: "all" }, { ...w.deps, targets: [okTarget] });
    expect(res.exitCode).toBe(exitCodeFor("USAGE_ERROR"));
    expect(res.stderr).toBeUndefined();
    expect(res.stdout).toContain("claude-code: skipped: ");
    expect(res.stdout).toMatch(/cursor: mcp: (added|removed|installed)/);
  });

  it("--capture adds only the capture Stop hook, idempotently, and uninstall removes it", async () => {
    const w = world();
    const args = { ...install, capture: true };
    const first = await execute(args, w.deps);
    expect(first.stdout).toContain("capture: Stop added");
    expect(first.stdout).not.toContain("save-nudge");
    const stop = JSON.parse(w.files.get(SETTINGS)!).hooks.Stop;
    expect(stop).toHaveLength(1);
    expect(stop[0].hooks[0].command).toBe("knowhow-axi hook capture-stop");
    expect((await execute(args, w.deps)).stdout).toContain("capture: unchanged");
    expect((await execute({ action: "status", agent: "claude-code" }, w.deps)).stdout).toContain("capture: installed");
    expect((await execute({ action: "uninstall", agent: "claude-code" }, w.deps)).stdout).toContain("capture: removed");
    expect(JSON.parse(w.files.get(SETTINGS)!).hooks?.Stop ?? []).toEqual([]);
  });

  it("is off by default: a plain install writes no capture hook", async () => {
    const w = world();
    expect((await execute(install, w.deps)).stdout).not.toContain("capture:");
    expect(w.files.get(SETTINGS)).not.toContain("capture-stop");
  });
});
