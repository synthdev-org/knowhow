// Registry of non-Claude agent targets. To add an agent: write its target file here and list it below.
import type { AgentFs } from "../../adapters/agent-fs.js";
import type { ClaudeCli } from "../../adapters/claude-cli.js";
import { codexTarget } from "./codex.js";
import { cursorTarget } from "./cursor.js";
import { opencodeTarget } from "./opencode.js";
import type { AgentTarget } from "./port.js";

export interface TargetDeps {
  home: string;
  fs: AgentFs;
  codex: ClaudeCli;
  opencode: ClaudeCli;
  codexHome?: string;
}

export const buildTargets = (d: TargetDeps): AgentTarget[] => [
  cursorTarget(d.home, d.fs),
  codexTarget(d.home, d.fs, d.codex, d.codexHome),
  opencodeTarget(d.home, d.fs, d.opencode),
];
