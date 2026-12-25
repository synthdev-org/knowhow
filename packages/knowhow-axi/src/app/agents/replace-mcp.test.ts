import { describe, expect, it } from "vitest";

import type { AgentFs } from "../../adapters/agent-fs.js";
import type { ClaudeCli, ClaudeCliResult } from "../../adapters/claude-cli.js";
import { execute, type InstallCommandDeps } from "../install-command.js";
import { buildTargets } from "./index.js";

const NEW = "https://new.example.com/mcp";
const OLD = "https://old.example.com/mcp";
const SECRET = "sk-old-literal-secret";
const CLAUDE_GET = `knowhow:\n  Scope: User config\n  Type: http\n  URL: ${OLD}\n  Headers:\n    Authorization: Bearer ${SECRET}\n`;
const CODEX_GET = JSON.stringify({ transport: { url: OLD, bearer_token_env_var: "OLD_ENV" } });

type Fail = { add?: boolean; restore?: boolean };
// Fake CLI holding one entry. The first add (the new url) fails when fail.add; a restore add (old url) fails when fail.restore.
function fakeCli(kind: "claude" | "codex", entry: { has: boolean }, fail: Fail) {
  const calls: string[][] = [];
  const cli: ClaudeCli = {
    async run(args): Promise<ClaudeCliResult | undefined> {
      if (args[0] === "--version") return { ok: true, stdout: "" };
      calls.push(args);
      if (args[1] === "get") return entry.has ? { ok: true, stdout: kind === "claude" ? CLAUDE_GET : CODEX_GET } : { ok: false, stdout: "" };
      if (args[1] === "remove") {
        entry.has = false;
        return { ok: true, stdout: "" };
      }
      const restoring = args.includes(OLD);
      if (restoring ? fail.restore : fail.add) return { ok: false, stdout: "" };
      entry.has = true;
      return { ok: true, stdout: "" };
    },
  };
  return { cli, calls };
}

function run(kind: "claude" | "codex", has: boolean, fail: Fail) {
  const entry = { has };
  const { cli, calls } = fakeCli(kind, entry, fail);
  const fs: AgentFs = { read: () => undefined, write: () => undefined, exists: () => false, remove: () => undefined, rmdirIfEmpty: () => undefined };
  const deps: InstallCommandDeps = {
    home: "/h",
    fs,
    claude: kind === "claude" ? cli : { run: async () => undefined },
    skill: async () => undefined,
    config: { flags: {}, env: { KNOWHOW_MCP_URL: NEW, KNOWHOW_API_KEY: "sk-new" } },
    targets: buildTargets({ home: "/h", fs, codex: kind === "codex" ? cli : { run: async () => undefined }, opencode: { run: async () => undefined } }),
  };
  return { entry, calls, go: () => execute({ action: "install", agent: kind === "claude" ? "claude-code" : "codex" }, deps) };
}

describe.each(["claude", "codex"] as const)("%s mcp replace", (kind) => {
  it("restores the previous entry when the add fails", async () => {
    const t = run(kind, true, { add: true });
    const res = await t.go();
    expect(res.stdout).toContain("mcp: previous entry restored");
    expect(res.stdout).toContain("mcp: FAILED");
    expect(res.exitCode).not.toBe(0);
    expect(t.entry.has).toBe(true);
    expect(t.calls.some((c) => c[1] === "add" && c.includes(OLD))).toBe(true);
  });

  it("reports a manual command (no credentials) when the restore also fails", async () => {
    const t = run(kind, true, { add: true, restore: true });
    const res = await t.go();
    expect(res.stdout).toContain("could not restore the previous entry");
    expect(res.stdout).toContain(OLD);
    expect(res.stdout).not.toContain(SECRET);
    expect(res.stdout).not.toContain("sk-new");
    expect(t.entry.has).toBe(false);
  });

  it("replaces when the add succeeds, without a restore", async () => {
    const t = run(kind, true, {});
    const res = await t.go();
    expect(res.stdout).toContain("mcp: updated");
    expect(res.stdout).not.toContain("restore");
    expect(t.calls.filter((c) => c[1] === "add")).toHaveLength(1);
  });

  it("with no previous entry, a failed add removes and restores nothing", async () => {
    const t = run(kind, false, { add: true });
    const res = await t.go();
    expect(res.stdout).toContain("mcp: FAILED");
    expect(res.stdout).not.toContain("restore");
    expect(t.calls.some((c) => c[1] === "remove")).toBe(false);
  });
});
