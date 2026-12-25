// opencode: ~/.config/opencode/opencode.json, { mcp: { servers: { name: { type: "remote", url, headers } } } } with
// `{env:NAME}` substitution in headers. Shape taken from what `opencode mcp add --global` itself writes (v2.5.1)
// and the opencode MCP docs. A config with comments (JSONC) is refused untouched. Also the managed instruction block in the documented global
// ~/.config/opencode/AGENTS.md, and plugins/knowhow-axi.js (first-prompt recall; see domain/opencode-plugin.ts).
import path from "node:path";

import type { AgentFs } from "../../adapters/agent-fs.js";
import type { ClaudeCli } from "../../adapters/claude-cli.js";
import { createJsonMcpTarget } from "./json-mcp.js";
import { OPENCODE_PLUGIN_FILE } from "../../domain/opencode-plugin.js";
import { instructionBlock, opencodePlugin, withPieces } from "./managed-files.js";
import type { AgentTarget } from "./port.js";

export function opencodeTarget(home: string, fs: AgentFs, cli: ClaudeCli): AgentTarget {
  const dir = path.join(home, ".config", "opencode");
  const mcp = createJsonMcpTarget({
    id: "opencode",
    fs,
    file: path.join(dir, "opencode.json"),
    path: ["mcp", "servers"],
    entry: (url) => ({ type: "remote", url, headers: { Authorization: "Bearer {env:KNOWHOW_API_KEY}" } }),
    detect: async () => fs.exists(dir) || (await cli.run(["--version"])) !== undefined,
  });
  return withPieces(mcp, [instructionBlock(fs, path.join(dir, "AGENTS.md")), opencodePlugin(fs, path.join(dir, "plugins", OPENCODE_PLUGIN_FILE))]);
}
