// `knowhow_sources` handler (spec-mcp-server.md "knowhow_sources"): what is indexed for the caller's tenant, grouped by
// project, with coverage figures. A thin adapter: the caller's viewer/access level come from the resolved identity only
// (the same `buildQueryContext` the search tools use), the join and every visibility decision live behind the port, and
// this file only maps the port's plain DTOs to the wire shape and groups them. Nothing here filters or counts.
import { buildQueryContext, type ResolvedIdentityForQuery } from "../domain/query-context.js";
import type { SourceCatalogEntry, SourceCatalogPort } from "./ports.js";

export interface WireSourceItem {
  source: string;
  label: string;
  enabled: boolean;
  documents: number;
  last_indexed_at: string | null;
  last_sync_at: string | null;
  sync_state: SourceCatalogEntry["syncState"];
  error_class: string | null;
  llm_enrichment: SourceCatalogEntry["llmEnrichment"];
  policy_tier: SourceCatalogEntry["policyTier"];
}

export interface WireSourceGroup {
  /** `null`: sources no project owns (all of them while projects are off). */
  project: string | null;
  enabled: boolean;
  sources: WireSourceItem[];
}

export interface WireSourcesOutput {
  projects_enabled: boolean;
  projects: WireSourceGroup[];
  totals: { sources: number; documents: number };
  /** The readable list was cut at the port's cap; never set by sources the caller cannot read. */
  truncated: boolean;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function handleSourcesTool(identity: ResolvedIdentityForQuery, deps: { sourceCatalog: SourceCatalogPort }): Promise<WireSourcesOutput> {
  const ctx = buildQueryContext(identity, undefined, false);
  const result = await deps.sourceCatalog.list({
    tenantId: ctx.tenantId,
    accessLevel: ctx.accessLevel,
    viewer: ctx.viewer ?? null,
    viewerGroups: [...(ctx.viewerGroups ?? [])],
  });

  const groups = new Map<string, WireSourceGroup>();
  for (const e of result.sources) {
    const key = e.project === null ? "\u0000" : `p:${e.project.name}`;
    const group = groups.get(key) ?? { project: e.project?.name ?? null, enabled: e.project?.enabled ?? true, sources: [] };
    group.sources.push({
      source: e.source,
      label: e.label,
      enabled: e.enabled,
      documents: e.documents,
      last_indexed_at: e.lastIndexedAt,
      last_sync_at: e.lastSyncAt,
      sync_state: e.syncState,
      error_class: e.errorClass,
      llm_enrichment: e.llmEnrichment,
      policy_tier: e.policyTier,
    });
    groups.set(key, group);
  }
  const projects = [...groups.values()]
    .map((g) => ({ ...g, sources: g.sources.sort((a, b) => cmp(a.source, b.source) || cmp(a.label, b.label)) }))
    .sort((a, b) => (a.project === null ? 1 : b.project === null ? -1 : cmp(a.project, b.project)));
  return {
    projects_enabled: result.projectsEnabled,
    projects,
    totals: { sources: result.sources.length, documents: result.sources.reduce((n, e) => n + e.documents, 0) },
    truncated: result.truncated,
  };
}
