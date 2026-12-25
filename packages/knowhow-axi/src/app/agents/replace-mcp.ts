// Shared "replace the knowhow MCP entry" step for agents driven through their own CLI (claude-code, codex).
// The CLIs cannot add over an existing name, so the old entry is removed first; if the add then fails, the
// previous entry is re-added from what was captured beforehand, so a failed install never leaves the user with none.
import type { ClaudeCli } from "../../adapters/claude-cli.js";

export interface ReplaceMcpSpec {
  removeArgs: string[];
  addArgs: string[];
  /** Args that re-create the previous entry (undefined when it could not be captured). Never holds a printed secret. */
  restoreArgs?: string[];
  /** Command shown to the user when restoring failed; must not contain credentials. */
  manualRestore: string;
}
export interface ReplaceMcpResult {
  added: boolean;
  /** One extra output line about restoration; set only when the add failed after a removal. */
  note?: string;
}

export async function replaceMcp(cli: ClaudeCli, spec: ReplaceMcpSpec): Promise<ReplaceMcpResult> {
  const removed = await cli.run(spec.removeArgs);
  const added = await cli.run(spec.addArgs);
  if (added?.ok) return { added: true };
  if (!removed?.ok) return { added: false }; // nothing was removed, so the previous entry is still there
  const restored = spec.restoreArgs === undefined ? undefined : await cli.run(spec.restoreArgs);
  return { added: false, note: restored?.ok ? "mcp: previous entry restored" : `mcp: could not restore the previous entry; re-add it manually: ${spec.manualRestore}` };
}
