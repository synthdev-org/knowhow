/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Composition-root adapter: mcp-server's ProjectCatalogPort over projects/'s ProjectAdmin.list
// (docs/plans/plan-rag-gaps-2026-12.md Phase 3; mcp-server may not import projects/, so this is wired here, rule 5).
// Maps to the narrow catalog DTO field by field (INV-S7): no containers, source ids, config or secret-presence flags,
// and it never calls `get` or `sourceIdsWithSecret`.
import type { ProjectCatalogPort, ProjectCatalogResult } from "@knowhow/mcp-server";
import type { ProjectAdmin } from "@knowhow/projects";
import { withTimeout } from "@knowhow/timeouts";

// Code-unit order: localeCompare depends on ICU/locale, so the 200-project truncation cut would differ per host.
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const MAX_CATALOG_PROJECTS = 200;
/** projects/'s own MAX_SCOPES per source. */
export const MAX_CATALOG_TAGS = 20;
export const CATALOG_TIMEOUT_MS = 5_000;

export interface ProjectCatalogDeps {
  /** PROJECTS_ENABLED. Off: every read is `unavailable/projects_disabled`, never an empty list. */
  readonly enabled: boolean;
  readonly admin: Pick<ProjectAdmin, "list">;
  readonly maxProjects?: number;
  readonly maxTags?: number;
  readonly timeoutMs?: number;
  readonly warn?: (event: string, fields: Record<string, unknown>) => void;
}

export function createProjectCatalog(deps: ProjectCatalogDeps): ProjectCatalogPort {
  const maxProjects = deps.maxProjects ?? MAX_CATALOG_PROJECTS;
  const maxTags = deps.maxTags ?? MAX_CATALOG_TAGS;
  return {
    async listProjects({ tenantId }): Promise<ProjectCatalogResult> {
      if (!deps.enabled) return { status: "unavailable", reason: "projects_disabled" };
      let rows;
      try {
        // No retry (rule 12: the caller sees `unavailable` and may re-read).
        rows = await withTimeout(deps.admin.list(tenantId), deps.timeoutMs ?? CATALOG_TIMEOUT_MS, "projects catalog");
      } catch (cause) {
        deps.warn?.("mcp_projects_catalog_failed", { error: cause instanceof Error ? cause.name : "unknown" });
        return { status: "unavailable", reason: "store_error" };
      }
      let truncated = rows.length > maxProjects;
      const projects = [...rows]
        .sort((a, b) => cmp(a.project.name, b.project.name) || cmp(a.project.id, b.project.id))
        .slice(0, maxProjects)
        .map(({ project, sources }) => {
          const enabled = project.status === "active";
          // A8: project names never become tags; a project's tags are its enabled sources' tags (none while it is disabled).
          const tags = enabled ? [...new Set(sources.filter((s) => s.status === "active").flatMap((s) => s.scopes))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : [];
          if (tags.length > maxTags) truncated = true;
          return { name: project.name, enabled, scopes: tags.slice(0, maxTags) };
        });
      return { status: "ok", projects, truncated };
    },
  };
}
