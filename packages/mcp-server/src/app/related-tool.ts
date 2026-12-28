// `knowhow_related` tool handler — maps 1:1 onto `search/app.GetRelated`
// (spec-mcp-server.md "knowhow_related"). LIVE this phase per
// docs/plans/plan-phase-4.md's slice instructions: its JSON shape freezes
// and this handler exists and calls the real `GetRelated`, but — with no
// `entities` table until Layer 4 — `GetRelated` itself is wired to always
// degrade to `NotFound` in Phase 4 (search/'s own doc comment on
// `get-related.ts`). This handler does NOT add any extra logic to "improve"
// that degraded response; doing so would be business logic leaking into the
// adapter (rule 7).
import { InvalidRefError } from "@knowhow/search";

import { ambiguousReference, invalidArgument, notFound } from "../domain/errors.js";
import { renderFactContext } from "../domain/fact-context.js";
import { resolveUseCompact, type FullContextDeps } from "../domain/full-context.js";
import { buildObservedQueryContext, type MemoryReadHooks, type ResolvedIdentityForQuery, type WireQueryContext } from "../domain/query-context.js";
import { renderEntityRef } from "../domain/refs.js";
import type { GetRelatedQueryPort } from "./ports.js";

const MIN_DEPTH = 1;
const MAX_DEPTH = 5;
export const DEFAULT_WIRE_RELATED_DEPTH = 1;

export interface WireRelatedInput {
  entity_ref: string;
  entity_type?: string;
  depth?: number;
  rel_filter?: string[];
  query_context?: WireQueryContext;
  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 (spec-axi.md R2.3) — same
  // additive, optional expansion escape hatch as `WireSearchInput.full_context`
  // (search-tool.ts) — see that file's doc comment for the full rationale.
  full_context?: boolean;
}

export interface WireEntityRef {
  ref: string;
  name: string;
  type: string;
}

export interface WireRelatedEdge {
  entity: WireEntityRef;
  rel: string;
  weight: number;
  path_depth: number;
  fact_context: ReturnType<typeof renderFactContext>;
}

export interface WireRelatedOutput {
  entity: WireEntityRef;
  related: WireRelatedEdge[];
}

function validateDepth(depth: number | undefined): number {
  if (depth === undefined) {
    return DEFAULT_WIRE_RELATED_DEPTH;
  }
  if (!Number.isInteger(depth) || depth < MIN_DEPTH || depth > MAX_DEPTH) {
    throw invalidArgument(`depth must be an integer between ${MIN_DEPTH} and ${MAX_DEPTH} (got ${String(depth)})`);
  }
  return depth;
}

export async function handleRelatedTool(
  input: WireRelatedInput,
  identity: ResolvedIdentityForQuery,
  deps: {
    getRelated: GetRelatedQueryPort;
  } & FullContextDeps &
    MemoryReadHooks,
): Promise<WireRelatedOutput> {
  const depth = validateDepth(input.depth);
  const queryContext = buildObservedQueryContext("related", identity, input.query_context, false, deps);

  let result;
  try {
    result = await deps.getRelated.execute(input.entity_ref, input.entity_type, depth, input.rel_filter, queryContext);
  } catch (cause) {
    if (cause instanceof InvalidRefError) {
      throw invalidArgument(cause.message);
    }
    throw cause;
  }

  if ("kind" in result) {
    if (result.kind === "NotFound") {
      throw notFound(`entity ${JSON.stringify(input.entity_ref)} not found`);
    }
    throw ambiguousReference(
      `entity_ref ${JSON.stringify(input.entity_ref)} is ambiguous across multiple entity types`,
      result.candidates.map((candidate) => ({ ref: renderEntityRef(candidate.id), type: candidate.type })),
    );
  }

  // R2.3's escape hatch — see domain/full-context.ts's `resolveUseCompact`
  // doc comment for the exact precedence rule. Resolved AFTER the query
  // above succeeds and is confirmed non-ambiguous/found (code-review finding
  // — see search-tool.ts's identical fix for the full rationale: firing
  // `onFullContextRequested` before a call that ultimately fails inflates
  // the rollout-usage signal with requests that never produced full-context
  // output).
  const useCompact = resolveUseCompact(deps, input.full_context);

  return {
    entity: { ref: renderEntityRef(result.entity.id), name: result.entity.name, type: result.entity.type },
    related: result.related.map((edge) => ({
      entity: { ref: renderEntityRef(edge.entity.id), name: edge.entity.name, type: edge.entity.type },
      rel: edge.rel,
      weight: edge.weight,
      path_depth: edge.pathDepth,
      fact_context: renderFactContext(edge.factContext, useCompact),
    })),
  };
}
