// `knowhow-axi install|uninstall|status claude-code`. Registers the knowhow MCP server through `claude mcp`
// (the supported way), installs the agent skill under ~/.claude/skills/knowhow and a SessionStart hook in
// ~/.claude/settings.json. Idempotent, edits only knowhow's own entries, and never writes the API key anywhere:
// the MCP header references `${KNOWHOW_API_KEY}`, which Claude Code expands from its own environment.
// All I/O sits behind injected ports so tests use fakes and a temp home.
import path from "node:path";

import type { AgentFs } from "../adapters/agent-fs.js";
import type { ClaudeCli } from "../adapters/claude-cli.js";
import { addHook, CAPTURE_HOOK_COMMAND, hasHook, HOOK_COMMAND, InvalidSettingsError, PROMPT_HOOK_COMMAND, removeHook, STOP_HOOK_COMMAND, type HookEvent } from "../domain/agent-settings.js";
import { InsecureTransportError, MissingCredentialError, MissingMcpUrlError, resolveConfig, type ConfigEnv, type ConfigFlags } from "../domain/config.js";
import { exitCodeFor } from "../domain/exit-codes.js";
import type { AgentTarget } from "./agents/port.js";
import { replaceMcp } from "./agents/replace-mcp.js";

export type InstallAction = "install" | "uninstall" | "status";
export const MCP_SERVER_NAME = "knowhow";
const KEY_HEADER = "Authorization: Bearer ${KNOWHOW_API_KEY}";
const SKILL_NAME_LINE = /^name:\s*knowhow\s*$/m;

export interface InstallArgs {
  action: InstallAction;
  agent: string;
  /** `install claude-code --save-nudge`: also add the opt-in Stop hook. */
  saveNudge?: boolean;
  /** `install claude-code --capture`: also add the opt-in capture Stop hook (proposals only; see plan-memory-auto-capture). */
  capture?: boolean;
}
export interface InstallCommandDeps {
  home: string;
  fs: AgentFs;
  claude: ClaudeCli;
  skill: () => Promise<string | undefined>;
  config: { flags: ConfigFlags; env: ConfigEnv };
  /** Non-Claude agents (cursor, codex, opencode); see ./agents. */
  targets?: AgentTarget[];
}
export interface CommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

interface Ctx {
  deps: InstallCommandDeps;
  out: string[];
  code: number;
  saveNudge?: boolean;
  capture?: boolean;
}

const skillFile = (home: string): string => path.join(home, ".claude", "skills", "knowhow", "SKILL.md");
const settingsFile = (home: string): string => path.join(home, ".claude", "settings.json");

function readSettings(fs: AgentFs, file: string): unknown {
  const raw = fs.read(file);
  if (raw === undefined || raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidSettingsError("not valid JSON");
  }
}

const manualAdd = (url: string): string => `claude mcp add --scope user --transport http ${MCP_SERVER_NAME} ${url} --header '${KEY_HEADER}'`;

// Rebuilds `claude mcp add` args for the previous entry from `claude mcp get` text (Type/URL/Headers lines).
// Only http/sse entries can be rebuilt; anything else returns undefined and the user gets a manual note.
function restoreArgs(getOut: string): string[] | undefined {
  const type = /^\s*Type:\s*(http|sse)\s*$/m.exec(getOut)?.[1];
  const prevUrl = /^\s*URL:\s*(\S+)\s*$/m.exec(getOut)?.[1];
  if (type === undefined || prevUrl === undefined) return undefined;
  const headers = (/^\s*Headers:\s*\n((?:[ \t]+\S.*\n?)*)/m.exec(getOut)?.[1] ?? "").split("\n").map((l) => l.trim()).filter((l) => l.includes(":"));
  return ["mcp", "add", "--scope", "user", "--transport", type, MCP_SERVER_NAME, prevUrl, ...headers.flatMap((h) => ["--header", h])];
}

async function mcpInstall(ctx: Ctx, url: string): Promise<void> {
  const { claude } = ctx.deps;
  const existing = await claude.run(["mcp", "get", MCP_SERVER_NAME]);
  if (existing === undefined) {
    ctx.out.push(`mcp: skipped, \`claude\` not found. Run manually: ${manualAdd(url)}`);
    return;
  }
  // Exact match on the URL line: a substring test would call `.../mcp-old` unchanged when `.../mcp` is wanted.
  if (existing.ok && /^\s*URL:\s*(\S+)\s*$/m.exec(existing.stdout)?.[1] === url) {
    ctx.out.push("mcp: unchanged");
    return;
  }
  const addArgs = ["mcp", "add", "--scope", "user", "--transport", "http", MCP_SERVER_NAME, url, "--header", KEY_HEADER];
  let ok: boolean;
  if (existing.ok) {
    const prev = restoreArgs(existing.stdout);
    // Redact header values: the manual command is printed and the previous header may be a literal credential.
    const shown = prev?.map((a, i) => (prev[i - 1] === "--header" ? `${a.split(":")[0]}: <your value>` : a)).join(" ");
    const r = await replaceMcp(claude, { removeArgs: ["mcp", "remove", MCP_SERVER_NAME, "--scope", "user"], addArgs, restoreArgs: prev, manualRestore: shown === undefined ? "(previous settings unknown; see `claude mcp list`)" : `claude ${shown}` });
    ok = r.added;
    if (r.note) ctx.out.push(r.note);
  } else ok = (await claude.run(addArgs))?.ok === true;
  if (ok) ctx.out.push(`mcp: ${existing.ok ? "updated" : "added"} (key is read from $KNOWHOW_API_KEY when Claude Code starts)`);
  else {
    ctx.code = exitCodeFor("INTERNAL_ERROR");
    ctx.out.push(`mcp: FAILED. Run manually: ${manualAdd(url)}`);
  }
}

async function skillInstall(ctx: Ctx): Promise<void> {
  const { fs, home, skill } = ctx.deps;
  const text = await skill();
  if (text === undefined || !SKILL_NAME_LINE.test(text)) {
    ctx.out.push("skill: skipped, no valid SKILL.md (pass --skills-url <base> / KNOWHOW_SKILLS_URL, or --skill-file <path>)");
    return;
  }
  const file = skillFile(home);
  if (fs.read(file) === text) {
    ctx.out.push("skill: unchanged");
    return;
  }
  fs.write(file, text);
  ctx.out.push(`skill: installed ${file}`);
}

interface HookSpec {
  label: string;
  event: HookEvent;
  command: string;
}
const SESSION_HOOK: HookSpec = { label: "hook", event: "SessionStart", command: HOOK_COMMAND };
const PROMPT_HOOK: HookSpec = { label: "prompt-hook", event: "UserPromptSubmit", command: PROMPT_HOOK_COMMAND };
const NUDGE_HOOK: HookSpec = { label: "save-nudge", event: "Stop", command: STOP_HOOK_COMMAND };
const CAPTURE_HOOK: HookSpec = { label: "capture", event: "Stop", command: CAPTURE_HOOK_COMMAND };

// One read, merge in memory, at most one write (so the one-time backup always holds the user's original file).
function hooksInstall(ctx: Ctx, specs: HookSpec[]): void {
  const { fs, home } = ctx.deps;
  const file = settingsFile(home);
  const original = readSettings(fs, file);
  let settings = original;
  for (const h of specs) {
    if (hasHook(settings, h.event, h.command)) ctx.out.push(`${h.label}: unchanged`);
    else {
      settings = addHook(settings, h.event, h.command);
      ctx.out.push(`${h.label}: ${h.event} added to ${file}`);
    }
  }
  if (settings !== original) fs.write(file, `${JSON.stringify(settings, null, 2)}\n`);
}

function resolveUrl(ctx: Ctx): string | undefined {
  try {
    return resolveConfig(ctx.deps.config.flags, ctx.deps.config.env).mcpUrl.toString();
  } catch (cause) {
    if (cause instanceof MissingCredentialError || cause instanceof MissingMcpUrlError || cause instanceof InsecureTransportError) {
      ctx.code = exitCodeFor(cause instanceof MissingCredentialError ? "AUTH_FAILURE" : "USAGE_ERROR");
      ctx.out.push(cause.message);
      return undefined;
    }
    throw cause;
  }
}

async function runInstall(ctx: Ctx): Promise<void> {
  const url = resolveUrl(ctx);
  if (url === undefined) return;
  await mcpInstall(ctx, url);
  await skillInstall(ctx);
  hooksInstall(ctx, [SESSION_HOOK, PROMPT_HOOK, ...(ctx.saveNudge ? [NUDGE_HOOK] : []), ...(ctx.capture ? [CAPTURE_HOOK] : [])]);
}

async function uninstallMcp(ctx: Ctx): Promise<void> {
  const existing = await ctx.deps.claude.run(["mcp", "get", MCP_SERVER_NAME]);
  if (existing === undefined) ctx.out.push("mcp: skipped, `claude` not found");
  else if (!existing.ok) ctx.out.push("mcp: not installed");
  else {
    const removed = await ctx.deps.claude.run(["mcp", "remove", MCP_SERVER_NAME, "--scope", "user"]);
    ctx.out.push(removed?.ok ? "mcp: removed" : `mcp: FAILED to remove; run: claude mcp remove ${MCP_SERVER_NAME} --scope user`);
    if (!removed?.ok) ctx.code = exitCodeFor("INTERNAL_ERROR");
  }
}

function uninstallSkill(ctx: Ctx): void {
  const { fs, home } = ctx.deps;
  const sf = skillFile(home);
  const text = fs.read(sf);
  if (text !== undefined && SKILL_NAME_LINE.test(text)) {
    fs.remove(sf);
    ctx.out.push("skill: removed");
  } else ctx.out.push(text === undefined ? "skill: not installed" : "skill: left alone (not knowhow's SKILL.md)");
}

function uninstallHooks(ctx: Ctx): void {
  const { fs, home } = ctx.deps;
  const file = settingsFile(home);
  let settings = readSettings(fs, file);
  const before = settings;
  for (const h of [SESSION_HOOK, PROMPT_HOOK, NUDGE_HOOK, CAPTURE_HOOK]) {
    if (!hasHook(settings, h.event, h.command)) ctx.out.push(`${h.label}: not installed`);
    else {
      settings = removeHook(settings, h.event, h.command);
      ctx.out.push(`${h.label}: removed`);
    }
  }
  if (settings !== before) fs.write(file, `${JSON.stringify(settings, null, 2)}\n`);
}

async function runUninstall(ctx: Ctx): Promise<void> {
  await uninstallMcp(ctx);
  uninstallSkill(ctx);
  uninstallHooks(ctx);
}

async function runStatus(ctx: Ctx): Promise<void> {
  const { claude, fs, home } = ctx.deps;
  const existing = await claude.run(["mcp", "get", MCP_SERVER_NAME]);
  ctx.out.push(`mcp: ${existing === undefined ? "unknown (claude not found)" : existing.ok ? "installed" : "missing"}`);
  const text = fs.read(skillFile(home));
  ctx.out.push(`skill: ${text !== undefined && SKILL_NAME_LINE.test(text) ? "installed" : "missing"}`);
  const settings = readSettings(fs, settingsFile(home));
  for (const h of [SESSION_HOOK, PROMPT_HOOK, NUDGE_HOOK, CAPTURE_HOOK]) ctx.out.push(`${h.label}: ${hasHook(settings, h.event, h.command) ? "installed" : "missing"}`);
}

async function runClaude(action: InstallAction, ctx: Ctx): Promise<void> {
  if (action === "install") await runInstall(ctx);
  else if (action === "uninstall") await runUninstall(ctx);
  else await runStatus(ctx);
}

async function runTarget(action: InstallAction, ctx: Ctx, target: AgentTarget): Promise<void> {
  if (action === "install") {
    const url = resolveUrl(ctx);
    if (url === undefined) return;
    const r = await target.install(url, { saveNudge: ctx.saveNudge, capture: ctx.capture });
    ctx.out.push(...r.lines);
    if (r.failed) ctx.code = exitCodeFor("INTERNAL_ERROR");
    return;
  }
  const r = await (action === "uninstall" ? target.uninstall() : target.status());
  ctx.out.push(...r.lines);
  if (r.failed) ctx.code = exitCodeFor("INTERNAL_ERROR");
}

async function runAll(args: InstallArgs, ctx: Ctx, targets: AgentTarget[], ids: string[]): Promise<void> {
  const { deps } = ctx;
  // "all": only agents that are present. Output lines are prefixed per agent; the exit code is the worst one.
  const run = async (id: string, step: (c: Ctx) => Promise<void>): Promise<void> => {
    const sub: Ctx = { deps, out: [], code: exitCodeFor("SUCCESS"), saveNudge: args.saveNudge, capture: args.capture };
    try {
      await step(sub);
    } catch (cause) {
      // One agent's malformed config must not stop the others or hide what it already reported.
      if (!(cause instanceof InvalidSettingsError)) throw cause;
      sub.out.push(`skipped: ${cause.message}`);
      sub.code = exitCodeFor("USAGE_ERROR");
    }
    ctx.out.push(...sub.out.map((l) => `${id}: ${l}`));
    if (sub.code !== exitCodeFor("SUCCESS")) ctx.code = sub.code;
  };
  const detected: string[] = [];
  if ((await deps.claude.run(["--version"])) !== undefined) {
    detected.push("claude-code");
    await run("claude-code", (c) => runClaude(args.action, c));
  }
  for (const t of targets) {
    if (!(await t.detect())) continue;
    detected.push(t.id);
    await run(t.id, (c) => runTarget(args.action, c, t));
  }
  if (detected.length === 0) ctx.out.push(`no supported agent found (looked for: ${ids.join(", ")})`);
}

export async function execute(args: InstallArgs, deps: InstallCommandDeps): Promise<CommandResult> {
  const targets = deps.targets ?? [];
  const ids = ["claude-code", ...targets.map((t) => t.id)];
  if (args.agent !== "all" && !ids.includes(args.agent)) {
    return { exitCode: exitCodeFor("USAGE_ERROR"), stderr: `knowhow-axi: unsupported agent "${args.agent}" (supported: ${ids.join(", ")}, all)` };
  }
  const ctx: Ctx = { deps, out: [], code: exitCodeFor("SUCCESS"), saveNudge: args.saveNudge, capture: args.capture };
  try {
    if (args.agent === "claude-code") await runClaude(args.action, ctx);
    else if (args.agent !== "all") await runTarget(args.action, ctx, targets.find((t) => t.id === args.agent) as AgentTarget);
    else await runAll(args, ctx, targets, ids);
  } catch (cause) {
    // Steps that ran before the bad file (mcp, skill) are still reported, so a partial install is never silent.
    if (cause instanceof InvalidSettingsError) return { exitCode: exitCodeFor("USAGE_ERROR"), ...(ctx.out.length > 0 ? { stdout: ctx.out.join("\n") } : {}), stderr: `knowhow-axi: ${cause.message}` };
    throw cause;
  }
  return { exitCode: ctx.code, stdout: ctx.out.join("\n") };
}
