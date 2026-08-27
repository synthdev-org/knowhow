// `knowhow_fetch` orchestration (docs/specs/spec-knowhow-axi.md R0.2;
// docs/plans/plan-deliver-axi-cli.md Phase 1 step 13, Phase 2). See
// `search-command.ts`'s header comment for the full rationale shared by all
// three `app/*-command.ts` files (the `execute(args, deps, options):
// Promise<{ exitCode; stdout?; stderr? }>` shape, why `deps.mcpClient` is a
// factory, why Phase 1's success path is a bare `JSON.stringify`, how
// Phase 2's rendering pipeline composes `domain/` helpers then
// `adapters/toon-encoding.ts`, and how the config-resolution/error-mapping
// boilerplate is shared via `query-command.ts`'s `runQueryCommand`).
//
// Unlike `search`/`related`, `knowhow_fetch`'s wire `content` field is the
// FULL, untruncated source (`packages/mcp-server/src/app/fetch-tool.ts`
// never calls `truncateContent` — only `search-tool.ts`/`related-tool.ts`'s
// preview fields do) — so this is the one command where the CLI's own
// client-side truncation (R3.1/R3.2) is the thing actually bounding output
// size, not just mirroring metadata the server already computed.
//
// R9.2 (spec-knowhow-axi.md) — a `fetch` result is a single, self-contained
// object: no `suggestions` field is ever added to the rendered output here
// (mirrors `suggested-next.ts`'s own `resultKind: "fetch-detail" ->
// undefined` contract; this file simply never calls it).
import { truncateContent } from "@knowhow/content-preview";

import { renderFactContextField } from "../domain/field-narrowing.js";
import { formatTruncationIndicator } from "../domain/render-format.js";
import { runQueryCommand, type CommandResult, type QueryCommandDeps, type RenderOptions } from "./query-command.js";

export interface FetchArgs {
  ref: string;
}

export type FetchCommandDeps = QueryCommandDeps;
export type { CommandResult, RenderOptions };

/**
 * A `knowhow_fetch` document-detail response has no `fact_context` key at
 * all (`WireDocumentDetail`, mcp-server's `fetch-tool.ts` — a document has
 * no fact backing it). A chunk/proposition detail always carries the key,
 * but its value can legitimately be `null` on the wire — every wire DTO
 * that carries this field types it `FactContext | null`
 * (`packages/indexing/src/domain/dtos.ts`'s `ChunkDetail`/
 * `PropositionDetail`), not just search results — so this delegates to
 * `renderFactContextField`, which passes a null value through untouched
 * instead of narrowing it.
 */
function renderFetchOutput(raw: Record<string, unknown>, options: RenderOptions): Record<string, unknown> {
  const rendered: Record<string, unknown> = { ...raw };

  if ("fact_context" in raw) {
    rendered.fact_context = renderFactContextField(raw.fact_context, options);
  }

  if (typeof raw.content === "string" && !options.full) {
    const preview = truncateContent(raw.content);
    const indicator = formatTruncationIndicator(preview);
    rendered.content = indicator === undefined ? preview.content : `${preview.content} ${indicator}`;
  }

  return rendered;
}

export async function execute(
  args: FetchArgs,
  deps: FetchCommandDeps,
  options: RenderOptions = {},
): Promise<CommandResult> {
  return runQueryCommand(deps, "knowhow_fetch", { ref: args.ref }, options, renderFetchOutput);
}
