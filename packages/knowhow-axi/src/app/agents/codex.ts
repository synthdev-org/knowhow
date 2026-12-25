// Codex CLI: registered through its own `codex mcp add --url … --bearer-token-env-var KNOWHOW_API_KEY` (flags and
// the config.toml it writes were checked against codex-cli 0.180.0), so we never hand-edit TOML. config.toml is
// copied to `config.toml.knowhow-backup` once before the first change. Also ~/.codex/hooks.json (SessionStart + UserPromptSubmit, plus the opt-in Stop save-nudge; proven live on 0.180.0) and a managed block in the global ~/.codex/AGENTS.md.
import path from "node:path";

import type { AgentFs } from "../../adapters/agent-fs.js";
import type { ClaudeCli } from "../../adapters/claude-cli.js";
import { BACKUP_SUFFIX } from "../../adapters/agent-fs.js";
import { replaceMcp } from "./replace-mcp.js";
import { codexHooks, instructionBlock, withPieces } from "./managed-files.js";
import { SERVER_NAME, type AgentTarget, type TargetResult } from "./port.js";

const KEY_ENV = "KNOWHOW_API_KEY";
const manual = (url: string): string => `codex mcp add ${SERVER_NAME} --url ${url} --bearer-token-env-var ${KEY_ENV}`;

export function codexTarget(home: string, fs: AgentFs, cli: ClaudeCli, codexHome: string | undefined): AgentTarget {
  const codexDir = codexHome ?? path.join(home, ".codex");
  const config = path.join(codexDir, "config.toml");
  const backup = (): void => {
    const text = fs.read(config);
    if (text !== undefined && fs.read(config + BACKUP_SUFFIX) === undefined) fs.write(config + BACKUP_SUFFIX, text);
  };
  async function current(): Promise<{ found: boolean; url?: string; keyEnv?: string } | undefined> {
    const res = await cli.run(["mcp", "get", SERVER_NAME, "--json"]);
    if (res === undefined) return undefined;
    if (!res.ok) return { found: false };
    try {
      const t = (JSON.parse(res.stdout) as { transport?: { url?: string; bearer_token_env_var?: string } }).transport ?? {};
      return { found: true, url: t.url, keyEnv: t.bearer_token_env_var };
    } catch {
      return { found: true };
    }
  }
  const mcp: AgentTarget = {
    id: "codex",
    detect: async () => fs.exists(path.dirname(config)) || (await cli.run(["--version"])) !== undefined,
    async install(url): Promise<TargetResult> {
      const cur = await current();
      if (cur === undefined) return { lines: [`mcp: skipped, \`codex\` not found. Run manually: ${manual(url)}`] };
      if (cur.found && cur.url === url && cur.keyEnv === KEY_ENV) return { lines: ["mcp: unchanged"] };
      backup();
      const addArgs = ["mcp", "add", SERVER_NAME, "--url", url, "--bearer-token-env-var", KEY_ENV];
      if (!cur.found) {
        if (!(await cli.run(addArgs))?.ok) return { failed: true, lines: [`mcp: FAILED. Run manually: ${manual(url)}`] };
        return { lines: [`mcp: added (key is read from $${KEY_ENV} when Codex starts)`] };
      }
      const prev = cur.url === undefined ? undefined : ["mcp", "add", SERVER_NAME, "--url", cur.url, ...(cur.keyEnv === undefined ? [] : ["--bearer-token-env-var", cur.keyEnv])];
      const r = await replaceMcp(cli, { removeArgs: ["mcp", "remove", SERVER_NAME], addArgs, restoreArgs: prev, manualRestore: prev === undefined ? "(previous settings unknown; see config.toml.knowhow-backup)" : `codex ${prev.join(" ")}` });
      if (!r.added) return { failed: true, lines: [`mcp: FAILED. Run manually: ${manual(url)}`, ...(r.note ? [r.note] : [])] };
      return { lines: [`mcp: ${cur.found ? "updated" : "added"} (key is read from $${KEY_ENV} when Codex starts)`] };
    },
    async uninstall(): Promise<TargetResult> {
      const cur = await current();
      if (cur === undefined) return { lines: ["mcp: skipped, `codex` not found"] };
      if (!cur.found) return { lines: ["mcp: not installed"] };
      backup();
      const removed = await cli.run(["mcp", "remove", SERVER_NAME]);
      return removed?.ok ? { lines: ["mcp: removed"] } : { failed: true, lines: [`mcp: FAILED to remove; run: codex mcp remove ${SERVER_NAME}`] };
    },
    async status(): Promise<TargetResult> {
      const cur = await current();
      return { lines: [`mcp: ${cur === undefined ? "unknown (codex not found)" : cur.found ? "installed" : "missing"}`] };
    },
  };
  return withPieces(mcp, [codexHooks(fs, path.join(codexDir, "hooks.json")), instructionBlock(fs, path.join(codexDir, "AGENTS.md"), path.join(codexDir, "AGENTS.override.md"))]);
}
