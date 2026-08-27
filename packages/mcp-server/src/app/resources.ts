// Resource handlers (spec-mcp-server.md "Resources"; docs/plans/plan-phase-4.md
// item 5). `knowhow://graph/{ref}` is LIVE this phase — it routes through
// `GetRelated`, an existing `Query` method, so it degrades-to-empty exactly
// like `knowhow_related` (reuses that tool's handler at `depth: 1`, no
// `rel_filter`/`entity_type`, verbatim — zero new logic here).
// `knowhow://documents`/`knowhow://stats` have NO `Query` method backing
// them at all (their only data path is the Phase-6 `Inventory` port), so
// they are declared but throw an explicit "not implemented until Phase 6"
// error — never a fake empty-success response.
import { NotImplementedUntilPhase6Error } from "../domain/errors.js";
import type { FullContextDeps } from "../domain/full-context.js";
import type { ResolvedIdentityForQuery } from "../domain/query-context.js";
import { handleRelatedTool, type WireRelatedOutput } from "./related-tool.js";
import type { GetRelatedQueryPort } from "./ports.js";

export async function handleGraphResource(
  entityRef: string,
  identity: ResolvedIdentityForQuery,
  // docs/plans/plan-axi-mcp-adaptation.md Phase 2 pre-existing gap, closed
  // here (found by `pnpm typecheck` while implementing Phase 3, not a Phase
  // 3 requirement itself): `handleRelatedTool`'s `deps` shape gained a
  // required `compactFactContextEnabled` in Phase 2, but this resource
  // handler — which forwards straight into `handleRelatedTool` — was never
  // updated to accept/thread it, leaving `tool-registrations.ts`'s
  // `knowhow://graph/{ref}` resource registration passing an incomplete
  // `deps` object. `false` default-equivalent behavior isn't assumed here;
  // the caller now supplies the SAME resolved `compactFactContextEnabled`
  // every other consumer of this deps shape does.
  deps: { getRelated: GetRelatedQueryPort } & FullContextDeps,
): Promise<WireRelatedOutput> {
  return handleRelatedTool({ entity_ref: entityRef }, identity, deps);
}

export function handleDocumentsResource(): never {
  throw new NotImplementedUntilPhase6Error("knowhow://documents");
}

export function handleStatsResource(): never {
  throw new NotImplementedUntilPhase6Error("knowhow://stats");
}
