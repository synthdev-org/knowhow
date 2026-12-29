// Real dependencies: the real CLI process (tsx src/cli.ts), a real temp git repo, a real temp HOME, a stub `claude`
// executable on PATH, and a real mcp-http-server for the SessionStart hook. Never touches the real ~/.claude.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createMcpServer, toonEncoder, type McpServerDeps } from "@knowhow/mcp-server";
import type { IdentityResolver } from "@knowhow/identity";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_TS_PATH = path.join(__dirname, "cli.ts");
const TSX_BIN = path.join(__dirname, "..", "node_modules", ".bin", "tsx");
const TOKEN = "valid-test-token";

const identityResolver: IdentityResolver = {
  resolve: async (c) => (c.kind === "api_key" && c.token === TOKEN ? { ok: true, principal: { tenantId: "t", accessLevel: "internal", subject: "s" } } : { ok: false, reason: "unauthenticated" }),
};

function buildDeps(): McpServerDeps {
  return {
    search: {
      execute: async () => ({
        results: [{ ref: { type: "chunk", id: "c1" }, content: "retries stop after 5", score: 0.9, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null, scopeMatch: "note" }],
        plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
      }),
    },
    getRef: { execute: async () => ({ kind: "NotFound" as const }) },
    getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
    identityResolver,
    compactFactContextEnabled: false,
    toonEncodingEnabled: true,
    toonEncoder,
  } as McpServerDeps;
}

// Async spawn: the in-process mcp server must keep serving while the child runs.
function runCli(args: string[], env: Record<string, string | undefined>, stdin?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, [CLI_TS_PATH, ...args], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("KNOWHOW_"))), ...env } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => (child.kill(), reject(new Error("cli timed out"))), 20_000);
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (status) => (clearTimeout(timer), resolve({ status, stdout, stderr })));
    child.stdin.end(stdin ?? "");
  });
}

async function deadPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

describe("knowhow-axi install / hook (real process, temp HOME)", () => {
  let home: string;
  let repo: string;
  let binDir: string;
  let close: () => Promise<void>;
  let baseUrl: string;
  const env = () => ({ HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: home, PATH: `${binDir}:${process.env.PATH}`, KNOWHOW_MCP_URL: baseUrl, KNOWHOW_API_KEY: TOKEN });

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "axi-home-"));
    repo = mkdtempSync(path.join(tmpdir(), "axi-repo-"));
    binDir = mkdtempSync(path.join(tmpdir(), "axi-bin-"));
    // Stub `claude`: `mcp get` fails until `mcp add` created a marker file, so install/uninstall/status are observable.
    const marker = path.join(home, "mcp-added");
    writeFileSync(path.join(binDir, "claude"), `#!/bin/sh\ncase "$2" in get) [ -f "${marker}" ] && echo "URL: ${"$"}{KNOWHOW_STUB_URL}" ; [ -f "${marker}" ];; add) touch "${marker}";; remove) rm -f "${marker}";; esac\n`);
    chmodSync(path.join(binDir, "claude"), 0o755);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/payments.git"], { cwd: repo });
    const listening = createMcpServer(buildDeps());
    await new Promise<void>((r) => listening.server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(listening.server.address() as AddressInfo).port}/mcp`;
    close = listening.close;
  });

  afterEach(async () => {
    await close();
    for (const d of [home, repo, binDir]) rmSync(d, { recursive: true, force: true });
  });

  it("install -> status -> reinstall (no change) -> uninstall, preserving a foreign hook and backing up settings", async () => {
    const settings = path.join(home, ".claude", "settings.json");
    mkdirSync(path.dirname(settings), { recursive: true });
    const original = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "other-tool" }] }] } });
    writeFileSync(settings, original);
    const skillFile = path.join(home, "SKILL.md");
    writeFileSync(skillFile, "---\nname: knowhow\n---\nhi\n");
    const e = { ...env(), KNOWHOW_STUB_URL: baseUrl };

    const first = await runCli(["install", "claude-code", "--skill-file", skillFile], e);
    expect(first.status).toBe(0);
    expect(first.stdout + first.stderr).not.toContain(TOKEN);
    expect(readFileSync(path.join(home, ".claude", "skills", "knowhow", "SKILL.md"), "utf8")).toContain("name: knowhow");
    expect(readFileSync(settings + ".knowhow-backup", "utf8")).toBe(original);
    expect(readFileSync(settings, "utf8")).toContain("other-tool");
    expect(readFileSync(settings, "utf8")).toContain("knowhow-axi hook session-start");
    expect(readFileSync(settings, "utf8")).toContain("knowhow-axi hook user-prompt");
    expect(readFileSync(settings, "utf8")).not.toContain("hook stop");

    expect((await runCli(["status", "claude-code"], e)).stdout).toBe("mcp: installed\nskill: installed\nhook: installed\nprompt-hook: installed\nsave-nudge: missing\ncapture: missing\n");
    const second = await runCli(["install", "claude-code", "--skill-file", skillFile], e);
    expect(second.stdout).toBe("mcp: unchanged\nskill: unchanged\nhook: unchanged\nprompt-hook: unchanged\n");

    const un = await runCli(["uninstall", "claude-code"], e);
    expect(un.status).toBe(0);
    expect(readFileSync(settings, "utf8")).not.toContain("knowhow-axi hook");
    expect(readFileSync(settings, "utf8")).toContain("other-tool");
    expect(existsSync(path.join(home, ".claude", "skills", "knowhow", "SKILL.md"))).toBe(false);
    expect((await runCli(["status", "claude-code"], e)).stdout).toBe("mcp: missing\nskill: missing\nhook: missing\nprompt-hook: missing\nsave-nudge: missing\ncapture: missing\n");
  });

  it("hook session-start prints a repo-scoped context block from a real server", async () => {
    const res = await runCli(["hook", "session-start"], env(), JSON.stringify({ cwd: repo, source: "startup" }));
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("acme/payments");
    expect(res.stdout).toContain("retries stop after 5");
  });

  it("install opencode writes the managed plugin under the temp HOME and uninstall removes only it", async () => {
    const dir = path.join(home, ".config", "opencode");
    mkdirSync(path.join(dir, "plugins"), { recursive: true });
    writeFileSync(path.join(dir, "plugins", "other.js"), "// other\n");
    const e = env();
    expect((await runCli(["install", "opencode"], e)).status).toBe(0);
    const plugin = path.join(dir, "plugins", "knowhow-axi.js");
    expect(readFileSync(plugin, "utf8")).toContain('["hook", "user-prompt"]');
    expect(readFileSync(path.join(dir, "opencode.json"), "utf8")).not.toContain(TOKEN);
    expect((await runCli(["uninstall", "opencode"], e)).status).toBe(0);
    expect(existsSync(plugin)).toBe(false);
    expect(readFileSync(path.join(dir, "plugins", "other.js"), "utf8")).toBe("// other\n");
  });

  it("an empty CODEX_HOME falls back to ~/.codex instead of the working directory", async () => {
    const e = env();
    expect((await runCli(["install", "codex"], { ...e, CODEX_HOME: undefined })).status).toBe(0);
    expect(existsSync(path.join(home, ".codex", "hooks.json"))).toBe(true);
    const status = await runCli(["status", "codex"], { ...e, CODEX_HOME: "" });
    expect(status.stdout).toContain("hook: installed");
  });

  it("install --save-nudge adds a Stop hook that uninstall removes", async () => {
    const settings = path.join(home, ".claude", "settings.json");
    const skillFile = path.join(home, "SKILL.md");
    writeFileSync(skillFile, "---\nname: knowhow\n---\nhi\n");
    const e = { ...env(), KNOWHOW_STUB_URL: baseUrl };
    expect((await runCli(["install", "claude-code", "--save-nudge", "--skill-file", skillFile], e)).status).toBe(0);
    expect(readFileSync(settings, "utf8")).toContain("knowhow-axi hook stop");
    expect((await runCli(["uninstall", "claude-code"], e)).status).toBe(0);
    expect(readFileSync(settings, "utf8")).not.toContain("knowhow-axi hook");
  });

  it("hook user-prompt recalls once per session, skips secrets, and prints the save line only when notes are configured", async () => {
    const stdin = (o: object) => JSON.stringify({ cwd: repo, session_id: "s-int-1", ...o });
    const long = "how does the payment retry backoff work here";
    const first = await runCli(["hook", "user-prompt"], env(), stdin({ prompt: long }));
    expect(first.status).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("retries stop after 5");
    expect(first.stdout).not.toContain("knowhow-axi remember");
    expect((await runCli(["hook", "user-prompt"], env(), stdin({ prompt: long }))).stdout).toBe("");

    const withNotes = { ...env(), KNOWHOW_NOTES_URL: "http://127.0.0.1:1", KNOWHOW_NOTES_KEY: "knk_notarealkey123456" };
    const secret = await runCli(["hook", "user-prompt"], withNotes, stdin({ session_id: "s-int-2", prompt: "use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to push" }));
    expect(secret.stdout).toBe("");
    const noted = await runCli(["hook", "user-prompt"], withNotes, stdin({ session_id: "s-int-2", prompt: long }));
    expect(noted.stdout).toContain("knowhow-axi remember <key>");
    expect(noted.stdout).toContain("visible to the whole tenant");
    expect(noted.stdout).not.toContain("knk_");
  });

  it("hook stop is silent by default and never loops when stop_hook_active", async () => {
    const withNotes = { ...env(), KNOWHOW_NOTES_URL: "http://127.0.0.1:1", KNOWHOW_NOTES_KEY: "knk_notarealkey123456" };
    for (let i = 0; i < 3; i++) await runCli(["hook", "user-prompt"], env(), JSON.stringify({ session_id: "s-int-3", prompt: "hi" }));
    expect((await runCli(["hook", "stop"], withNotes, JSON.stringify({ session_id: "s-int-3", stop_hook_active: true }))).stdout).toBe("");
    const nudge = await runCli(["hook", "stop"], withNotes, JSON.stringify({ session_id: "s-int-3", stop_hook_active: false }));
    expect(JSON.parse(nudge.stdout)).toMatchObject({ decision: "block" });
    expect((await runCli(["hook", "stop"], withNotes, JSON.stringify({ session_id: "s-int-3" }))).stdout).toBe("");
  });

  it("hook exits 0 with no output when the server is down", async () => {
    const res = await runCli(["hook", "session-start"], { ...env(), KNOWHOW_MCP_URL: `http://127.0.0.1:${await deadPort()}/mcp` }, JSON.stringify({ cwd: repo }));
    expect(res).toEqual({ status: 0, stdout: "", stderr: "" });
  });
});
