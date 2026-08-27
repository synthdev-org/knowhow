// `knowhow_related` orchestration (docs/specs/spec-knowhow-axi.md R0.3;
// docs/plans/plan-deliver-axi-cli.md Phase 1 step 13, Phase 2). See
// `search-command.ts`'s header comment for the full rationale shared by all
// three `app/*-command.ts` files (the `execute(args, deps, options):
// Promise<{ exitCode; stdout?; stderr? }>` shape, why `deps.mcpClient` is a
// factory, why Phase 1's success path is a bare `JSON.stringify`, how
// Phase 2's rendering pipeline composes `domain/` helpers then
// `adapters/toon-encoding.ts`, and how the config-resolution/error-mapping
// boilerplate is shared via `query-command.ts`'s `runQueryCommand`).
//
// `knowhow_related`'s edges carry no `content` field at all
// (`WireRelatedEdge`, mcp-server's `related-tool.ts` — entity/rel/weight/
// depth data only), so there is no truncation concept here (R3) and no
// `suggested_next` hint concept either (R9.1's fetch/related hints are
// computed from a search result's `content_truncated`/`related_entities`,
// neither of which this command's own output has) — this file only ever
// applies R2.1/R2.2's fact-context narrowing/escape-hatch and R5.1's
// definitive-empty-state rendering.
import { renderFactContextField } from "../domain/field-narrowing.js";
import { formatResultCount } from "../domain/render-format.js";
import { runQueryCommand, type CommandResult, type QueryCommandDeps, type RenderOptions } from "./query-command.js";

export interface RelatedArgs {
  entityRef: string;
  entityType?: string;
  depth?: number;
  relFilter?: string[];
}

export type RelatedCommandDeps = QueryCommandDeps;
export type { CommandResult, RenderOptions };

function toToolArgs(args: RelatedArgs): Record<string, unknown> {
  const toolArgs: Record<string, unknown> = { entity_ref: args.entityRef };
  if (args.entityType !== undefined) {
    toolArgs.entity_type = args.entityType;
  }
  if (args.depth !== undefined) {
    toolArgs.depth = args.depth;
  }
  if (args.relFilter !== undefined) {
    toolArgs.rel_filter = args.relFilter;
  }
  return toolArgs;
}

/**
 * A `WireRelatedEdge`'s `fact_context` can legitimately be `null` on the
 * wire — `packages/indexing/src/domain/dtos.ts`'s `RelatedEdge.factContext`
 * is typed `FactContext | null` ("from the links row's fact_context, when
 * present") — so this delegates to `renderFactContextField`, which passes a
 * null value through untouched instead of narrowing it. `options.fullContext`
 * (R2.2) restores the full shape untouched instead of narrowing.
 */
function renderRelatedEdge(edge: Record<string, unknown>, options: RenderOptions): Record<string, unknown> {
  return { ...edge, fact_context: renderFactContextField(edge.fact_context, options) };
}

function renderRelatedOutput(raw: Record<string, unknown>, options: RenderOptions): Record<string, unknown> {
  const edges = Array.isArray(raw.related) ? (raw.related as Record<string, unknown>[]) : [];
  return {
    entity: raw.entity,
    result_count: formatResultCount(edges.length),
    related: edges.map((edge) => renderRelatedEdge(edge, options)),
  };
}

export async function execute(
  args: RelatedArgs,
  deps: RelatedCommandDeps,
  options: RenderOptions = {},
): Promise<CommandResult> {
  return runQueryCommand(deps, "knowhow_related", toToolArgs(args), options, renderRelatedOutput);
}
