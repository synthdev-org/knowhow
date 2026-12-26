// Cold-start NFR guard: install/uninstall/status/hook must not statically load the MCP SDK, toon or the
// search/fetch/related commands; cli.ts reaches them only through dynamic import().
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const FILES = ["app/install-command.ts", "app/hook-command.ts", "adapters/agent-fs.ts", "adapters/claude-cli.ts", "adapters/git-remote.ts", "adapters/hook-state.ts", "adapters/skill-source.ts"];
const HEAVY = /^import\s+(?!type\b)[^;]*from\s+["'](@modelcontextprotocol\/sdk[^"']*|@toon-format\/toon|\.\.\/adapters\/(mcp-client|toon-encoding)\.js|\.\/(search|fetch|related|query)-command\.js)["']/m;

describe("cold start", () => {
  it.each(FILES)("%s has no static heavy import", (file) => {
    expect(readFileSync(path.join(here, file), "utf8")).not.toMatch(HEAVY);
  });
});
