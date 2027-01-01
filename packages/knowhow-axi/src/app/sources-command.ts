// `knowhow_sources` orchestration (spec-mcp-server.md "knowhow_sources"): no arguments, and the server already returns a
// compact, closed shape (projects -> sources with coverage figures), so the rendering adds only a one-line summary ahead
// of the tool's own fields. Config resolution, error mapping and TOON encoding are `runQueryCommand`'s, like its siblings.
import { runQueryCommand, type CommandResult, type QueryCommandDeps, type RenderOptions } from "./query-command.js";

export type SourcesCommandDeps = QueryCommandDeps;
export type { CommandResult, RenderOptions };

function renderSourcesOutput(raw: Record<string, unknown>): Record<string, unknown> {
  const totals = raw.totals as { sources?: number; documents?: number } | undefined;
  const summary = `${totals?.sources ?? 0} sources, ${totals?.documents ?? 0} documents${raw.truncated === true ? " (list truncated at the server cap)" : ""}`;
  return { summary, ...raw };
}

export async function execute(deps: SourcesCommandDeps, options: RenderOptions = {}): Promise<CommandResult> {
  return runQueryCommand(deps, "knowhow_sources", {}, options, renderSourcesOutput);
}
