// Extras an agent target adds next to its MCP entry: a managed instruction block in a markdown file and hooks in a
// hooks.json. Each piece returns report lines and edits only knowhow's own entries (see domain/managed-block.ts and
// domain/agent-settings.ts / cursor-hooks.ts); every write goes through AgentFs (atomic, backup once).
import type { AgentFs } from "../../adapters/agent-fs.js";
import { AGENT_INSTRUCTIONS } from "../../domain/agent-instructions.js";
import { addHook, CAPTURE_HOOK_COMMAND, hasHook, HOOK_COMMAND, InvalidSettingsError, PROMPT_HOOK_COMMAND, removeHook, STOP_HOOK_COMMAND } from "../../domain/agent-settings.js";
import { addCursorHook, hasCursorHook, removeCursorHook } from "../../domain/cursor-hooks.js";
import { OPENCODE_PLUGIN, OPENCODE_PLUGIN_MARKER } from "../../domain/opencode-plugin.js";
import { hasBlock, InvalidBlockError, removeBlock, upsertBlock } from "../../domain/managed-block.js";
import type { AgentTarget, InstallOpts, TargetResult } from "./port.js";

export interface Piece {
  install(opts?: InstallOpts): TargetResult;
  uninstall(): TargetResult;
  status(): TargetResult;
}

function readJson(fs: AgentFs, file: string): unknown {
  const raw = fs.read(file);
  if (raw === undefined || raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidSettingsError(`${file} is not valid JSON`);
  }
}
const writeJson = (fs: AgentFs, file: string, v: unknown): void => {
  if (Object.keys(v as object).length === 0 && fs.read(file) !== undefined) fs.remove(file);
  else fs.write(file, `${JSON.stringify(v, null, 2)}\n`);
};

/** Managed block with the shared instructions in a markdown file the agent loads (AGENTS.md). */
export function instructionBlock(fs: AgentFs, file: string, overrideFile?: string): Piece {
  // Codex loads AGENTS.override.md instead of AGENTS.md in the same directory; we warn and never edit it.
  const hidden = (): string[] =>
    overrideFile !== undefined && (fs.read(overrideFile) ?? "").trim() !== "" ? [`WARNING: ${overrideFile} exists and Codex loads it instead of ${file}, so the knowhow instructions are NOT seen. Remove or merge that override file.`] : [];
  return {
    install() {
      const text = fs.read(file) ?? "";
      const next = upsertBlock(text, AGENT_INSTRUCTIONS);
      if (next === text) return { lines: ["instructions: unchanged", ...hidden()] };
      fs.write(file, next);
      return { lines: [`instructions: ${hasBlock(text) ? "updated" : "added"} block in ${file}`, ...hidden()] };
    },
    uninstall() {
      const text = fs.read(file);
      if (text === undefined || !hasBlock(text)) return { lines: ["instructions: not installed"] };
      const next = removeBlock(text);
      if (next.trim() === "") fs.remove(file);
      else fs.write(file, next);
      return { lines: ["instructions: removed"] };
    },
    status: () => ({ lines: [`instructions: ${hasBlock(fs.read(file) ?? "") ? "installed" : "missing"}`, ...hidden()] }),
  };
}

const CODEX_HOOKS = [
  { label: "hook", event: "SessionStart", command: HOOK_COMMAND },
  { label: "prompt-hook", event: "UserPromptSubmit", command: PROMPT_HOOK_COMMAND },
  { label: "save-nudge", event: "Stop", command: STOP_HOOK_COMMAND, optIn: "saveNudge" },
  { label: "capture", event: "Stop", command: CAPTURE_HOOK_COMMAND, optIn: "capture" },
] as const;
const TRUST_NOTE = "hooks: Codex skips hooks until you trust them: start codex and run /hooks to review and trust (install cannot do this for you)";

/** Codex $CODEX_HOME/hooks.json: Claude Code's group shape. SessionStart/UserPromptSubmit print plain text; Stop must print JSON
 * (`{"decision":"block","reason"}`) and carries `stop_hook_active`, so the Claude Stop hook is reused (verified on codex-cli 0.180.0). */
export function codexHooks(fs: AgentFs, file: string): Piece {
  return {
    install(opts) {
      const original = readJson(fs, file);
      let cur = original;
      const lines: string[] = [];
      for (const h of CODEX_HOOKS) {
        if ("optIn" in h && !opts?.[h.optIn]) continue;
        if (hasHook(cur, h.event, h.command)) lines.push(`${h.label}: unchanged`);
        else {
          cur = addHook(cur, h.event, h.command);
          lines.push(`${h.label}: ${h.event} added to ${file}`);
        }
      }
      if (cur !== original) writeJson(fs, file, cur);
      lines.push(TRUST_NOTE);
      return { lines };
    },
    uninstall() {
      const original = readJson(fs, file);
      let cur = original;
      const lines: string[] = [];
      for (const h of CODEX_HOOKS) {
        if (!hasHook(cur, h.event, h.command)) lines.push(`${h.label}: not installed`);
        else {
          cur = removeHook(cur, h.event, h.command);
          lines.push(`${h.label}: removed`);
        }
      }
      if (cur !== original) writeJson(fs, file, cur);
      return { lines };
    },
    status() {
      const cur = readJson(fs, file);
      return { lines: [...CODEX_HOOKS.map((h) => `${h.label}: ${hasHook(cur, h.event, h.command) ? "installed" : "missing"}`), TRUST_NOTE] };
    },
  };
}

/** Cursor ~/.cursor/hooks.json sessionStart entry (flat shape, `{ additional_context }` stdout). */
export function cursorHooks(fs: AgentFs, file: string, claudeSettings?: string): Piece {
  // Cursor loads Claude Code's settings hooks too ("Third-Party Imports", on by default, no dedup), so recall could fire twice.
  const twice = (): string[] => {
    try {
      return claudeSettings !== undefined && hasHook(readJson(fs, claudeSettings), "SessionStart", HOOK_COMMAND)
        ? [`WARNING: ${claudeSettings} also has the knowhow SessionStart hook and Cursor may load it as a third-party hook, so recall can run twice (a short dedup window makes the second run a no-op). Turn off Third-Party Imports in Cursor settings to avoid it.`]
        : [];
    } catch {
      return [];
    }
  };
  return {
    install() {
      const cur = readJson(fs, file);
      if (hasCursorHook(cur)) return { lines: ["hook: unchanged", ...twice()] };
      writeJson(fs, file, addCursorHook(cur));
      return { lines: [`hook: sessionStart added to ${file}`, ...twice()] };
    },
    uninstall() {
      const cur = readJson(fs, file);
      if (!hasCursorHook(cur)) return { lines: ["hook: not installed"] };
      writeJson(fs, file, removeCursorHook(cur));
      return { lines: ["hook: removed"] };
    },
    status: () => ({ lines: [`hook: ${hasCursorHook(readJson(fs, file)) ? "installed" : "missing"}`, ...twice()] }),
  };
}

/** opencode plugin file we own outright (marker on line 1); a same-named file without the marker is never touched. */
export function opencodePlugin(fs: AgentFs, file: string): Piece {
  const ours = (text: string | undefined): boolean => text?.startsWith(OPENCODE_PLUGIN_MARKER) === true;
  const guard = (text: string | undefined): void => {
    if (text !== undefined && !ours(text)) throw new InvalidSettingsError(`${file} exists and is not knowhow's; left untouched`);
  };
  return {
    install() {
      const text = fs.read(file);
      guard(text);
      if (text === OPENCODE_PLUGIN) return { lines: ["plugin: unchanged"] };
      fs.write(file, OPENCODE_PLUGIN);
      return { lines: [`plugin: ${text === undefined ? "added" : "updated"} ${file} (first-prompt recall)`] };
    },
    uninstall() {
      const text = fs.read(file);
      guard(text);
      if (text === undefined) return { lines: ["plugin: not installed"] };
      fs.remove(file);
      return { lines: ["plugin: removed"] };
    },
    status() {
      const text = fs.read(file);
      return { lines: [`plugin: ${text === undefined ? "missing" : ours(text) ? "installed" : "foreign file in the way"}`] };
    },
  };
}

/** The target plus extra pieces; a malformed file is reported on that piece and fails the run, others still run. */
export function withPieces(base: AgentTarget, pieces: Piece[]): AgentTarget {
  const each = async (run: (p: Piece) => TargetResult, first: Promise<TargetResult>): Promise<TargetResult> => {
    const res = await first;
    const lines = [...res.lines];
    let failed = res.failed;
    for (const p of pieces) {
      try {
        lines.push(...run(p).lines);
      } catch (cause) {
        if (!(cause instanceof InvalidSettingsError || cause instanceof InvalidBlockError)) throw cause;
        lines.push(`skipped: ${cause.message}`);
        failed = true;
      }
    }
    return { lines, failed };
  };
  return {
    id: base.id,
    detect: () => base.detect(),
    install: (url, opts) => each((p) => p.install(opts), base.install(url, opts)),
    uninstall: () => each((p) => p.uninstall(), base.uninstall()),
    status: () => each((p) => p.status(), base.status()),
  };
}
