// Cursor: ~/.cursor/mcp.json, { mcpServers: { name: { url, headers } } }, `${env:NAME}` interpolation in headers
// (Cursor MCP docs). Also ~/.cursor/hooks.json sessionStart (the only Cursor hook whose output reaches the model:
// `beforeSubmitPrompt` cannot add context, so there is no first-prompt recall). Rules are per project, see `setup --write`.
import path from "node:path";

import type { AgentFs } from "../../adapters/agent-fs.js";
import { createJsonMcpTarget } from "./json-mcp.js";
import { cursorHooks, withPieces } from "./managed-files.js";
import type { AgentTarget } from "./port.js";

export function cursorTarget(home: string, fs: AgentFs): AgentTarget {
  const mcp = createJsonMcpTarget({
    id: "cursor",
    fs,
    file: path.join(home, ".cursor", "mcp.json"),
    path: ["mcpServers"],
    entry: (url) => ({ url, headers: { Authorization: "Bearer ${env:KNOWHOW_API_KEY}" } }),
    detect: async () => fs.exists(path.join(home, ".cursor")),
  });
  return withPieces(mcp, [cursorHooks(fs, path.join(home, ".cursor", "hooks.json"), path.join(home, ".claude", "settings.json"))]);
}
