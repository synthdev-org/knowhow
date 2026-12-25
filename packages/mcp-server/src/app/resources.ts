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
import type { AccessLevel } from "@knowhow/identity";

import type { GetRelatedQueryPort, McpServerDeps, ProjectsResourceOutcome } from "./ports.js";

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

/**
 * `knowhow://projects` (docs/plans/plan-rag-gaps-2026-12.md Phase 3, R4). Lists the caller's tenant's projects with the
 * scope tags to pass in `query_context.scopes`. Three honest states: `ok` (with `truncated` when a cap cut data),
 * `denied` (below the configured minimum access level) and `unavailable`; an empty `ok` list means "no projects", never
 * "disabled" or "failed". The wire shape is built field by field (an allowlist), so nothing else the catalog returns can leak.
 */
export type WireProjectsOutput =
  | { status: "ok"; projects: { name: string; enabled: boolean; scopes: string[] }[]; truncated: boolean }
  | { status: "unavailable"; reason: "projects_disabled" | "store_error" }
  | { status: "denied"; reason: "insufficient_access_level" };

const ACCESS_RANK: Record<AccessLevel, number> = { public: 0, internal: 1, restricted: 2, confidential: 3 };

export const DEFAULT_PROJECTS_MIN_ACCESS_LEVEL: AccessLevel = "internal";

type ProjectsResourceDeps = Pick<McpServerDeps, "projectCatalog" | "projectsResourceMinAccessLevel" | "onProjectsResourceRead" | "auditLog">;

export async function handleProjectsResource(identity: ResolvedIdentityForQuery, deps: ProjectsResourceDeps): Promise<WireProjectsOutput> {
  const finish = (output: WireProjectsOutput, outcome: ProjectsResourceOutcome, count: number): WireProjectsOutput => {
    const reason = output.status === "ok" ? undefined : output.reason;
    // Observability must never fail the read.
    try {
      deps.onProjectsResourceRead?.(outcome, reason);
      deps.auditLog?.("projects_resource_read", { subject: identity.subject ?? "unknown", outcome, count });
    } catch {
      /* ignored */
    }
    return output;
  };
  const min = deps.projectsResourceMinAccessLevel ?? DEFAULT_PROJECTS_MIN_ACCESS_LEVEL;
  // eslint-disable-next-line security/detect-object-injection -- Codacy false positive: both keys are the closed AccessLevel union, not user input.
  if (!(ACCESS_RANK[identity.accessLevel] >= ACCESS_RANK[min])) {
    return finish({ status: "denied", reason: "insufficient_access_level" }, "denied", 0);
  }
  if (!deps.projectCatalog) return finish({ status: "unavailable", reason: "projects_disabled" }, "unavailable", 0);
  let result;
  try {
    // tenant_id comes only from the resolved principal, never from the URI.
    result = await deps.projectCatalog.listProjects({ tenantId: identity.tenantId });
  } catch {
    return finish({ status: "unavailable", reason: "store_error" }, "unavailable", 0);
  }
  if (result.status !== "ok") return finish({ status: "unavailable", reason: result.reason }, "unavailable", 0);
  const projects = result.projects.map((p) => ({ name: p.name, enabled: p.enabled, scopes: [...p.scopes] }));
  return finish({ status: "ok", projects, truncated: result.truncated }, "ok", projects.length);
}
