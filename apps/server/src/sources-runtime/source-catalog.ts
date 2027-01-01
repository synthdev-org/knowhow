/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Composition-root adapter: mcp-server's SourceCatalogPort (spec-mcp-server.md "knowhow_sources"). A read-model join over
// four modules' public ports, composed here because no module may read another's tables (rule 11) and mcp-server may
// import none of them (rule 5): indexing's SourceCoverageReader (documents, already narrowed to what THIS caller can
// read), the connector runtime's health and instance list, projects/'s list and indexing's container policy list.
//
// VISIBILITY. The only source of "this caller may see this" is (1) the coverage reader, which applies search's own
// viewer and sensitivity predicates to documents, and (2) for a source with nothing readable yet (never synced, or
// everything in it above the caller's level), the sensitivity the operator DECLARED for that container, compared with the
// caller's access level exactly as search compares a fact's. A container declared above the caller's level and with no
// readable document is dropped before anything is counted, so no total, `truncated` flag or error reveals it.
//
// Output is a closed set of fields: no config, URLs, tokens, ids of secrets, or raw error text (only the server-side
// error class).
import type { ConnectorHealthSummary, ConnectorInstanceConfig } from "@knowhow/connectors-runtime";
import { resolveContextDefaults } from "@knowhow/connectors-runtime";
import type { ContainerIndexingPolicyView, SourceCoverageReader, SourceCoverageRow } from "@knowhow/indexing";
import type { SourceCatalogCaller, SourceCatalogEntry, SourceCatalogPort, SourceCatalogResult } from "@knowhow/mcp-server";
import type { ProjectWithSources } from "@knowhow/projects";
import { withTimeout } from "@knowhow/timeouts";

export const MAX_CATALOG_SOURCES = 500;
export const SOURCE_CATALOG_TIMEOUT_MS = 15_000;

const RANK: ReadonlyMap<string, number> = new Map([["public", 0], ["internal", 1], ["restricted", 2], ["confidential", 3]]);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (source: string, containerKey: string | null): string => `${source}\0${containerKey ?? ""}`;
// Sources whose content is pushed or generated, so they legitimately have no pull container: webhook feeds, agent notes
// and beliefs, generated conventions profiles. Any other source with documents but no declaring container is `undeclared`.
const PUSH_SOURCES: ReadonlySet<string> = new Set(["webhook", "agent-notes", "agent-beliefs", "conventions"]);
const latest = (...times: (string | null)[]): string | null => times.reduce<string | null>((a, t) => (t !== null && (a === null || new Date(t) > new Date(a)) ? t : a), null);

export interface SourceCatalogDeps {
  readonly coverage: Pick<SourceCoverageReader, "list">;
  readonly health: (tenantId: string) => Promise<readonly Pick<ConnectorHealthSummary, "connectorInstance" | "containerKey" | "status" | "lastIncrementalAt" | "lastSweepAt" | "errorClass">[]>;
  readonly instances: () => Promise<readonly ConnectorInstanceConfig[]>;
  /** PROJECTS_ENABLED. Off: no grouping, `projectsEnabled: false`. */
  readonly projects: { readonly enabled: boolean; list(tenantId: string): Promise<readonly ProjectWithSources[]> };
  readonly containerPolicies: { list(tenantId: string): Promise<readonly Pick<ContainerIndexingPolicyView, "source" | "containerKey">[]> };
  readonly maxSources?: number;
  readonly timeoutMs?: number;
}

export interface Declared {
  readonly source: string;
  readonly containerKey: string;
  readonly instance: string | null;
  readonly sensitivity: SourceCatalogCaller["accessLevel"];
  readonly enabled: boolean;
  readonly project: { name: string; enabled: boolean } | null;
}

type HealthRow = Awaited<ReturnType<SourceCatalogDeps["health"]>>[number];
type SyncState = SourceCatalogEntry["syncState"];

export function createSourceCatalog(deps: SourceCatalogDeps): SourceCatalogPort {
  const max = deps.maxSources ?? MAX_CATALOG_SOURCES;
  return {
    list: (caller) => withTimeout(build(deps, caller, max), deps.timeoutMs ?? SOURCE_CATALOG_TIMEOUT_MS, "source catalog"),
  };
}

/** What the operator declared, keyed (source, container). Project rows win over the env instance of the same container. */
export function declaredContainers(instances: readonly ConnectorInstanceConfig[], projects: readonly ProjectWithSources[], tenantId: string): Map<string, Declared> {
  const declared = new Map<string, Declared>();
  for (const inst of instances.filter((i) => i.tenantId === tenantId)) {
    for (const c of inst.containers) {
      declared.set(keyOf(inst.source, c.containerKey), {
        source: inst.source,
        containerKey: c.containerKey,
        instance: inst.connectorInstance,
        sensitivity: resolveContextDefaults(inst.defaultContextDefaults, c.contextDefaultsOverride).sensitivity,
        enabled: true,
        project: null,
      });
    }
  }
  for (const { project, sources } of projects) {
    for (const s of sources) {
      const prior = declared.get(keyOf(s.source, s.containerKey));
      declared.set(keyOf(s.source, s.containerKey), {
        source: s.source,
        containerKey: s.containerKey,
        instance: prior?.instance ?? null,
        sensitivity: s.sensitivity,
        enabled: project.status === "active" && s.status === "active",
        project: { name: project.name, enabled: project.status === "active" },
      });
    }
  }
  return declared;
}

const syncTime = (h: Pick<HealthRow, "lastIncrementalAt" | "lastSweepAt">): number => {
  const t = latest(h.lastIncrementalAt, h.lastSweepAt);
  return t === null ? -Infinity : new Date(t).getTime();
};

/**
 * Several health rows can match one (source, container) pair (two instances of a source declaring the same key): the
 * most recent last sync wins, ties broken by the smaller instance name, so the answer never depends on list order.
 */
export function pickHealth(health: readonly HealthRow[], instanceSource: ReadonlyMap<string, string>, source: string, containerKey: string): HealthRow | undefined {
  return health
    .filter((h) => h.containerKey === containerKey && instanceSource.get(h.connectorInstance) === source)
    .sort((a, b) => syncTime(b) - syncTime(a) || cmp(a.connectorInstance, b.connectorInstance))[0];
}

const HEALTH_STATE: Readonly<Record<string, SyncState>> = { healthy: "ok", recent_error: "failing", quarantined: "quarantined" };

export function resolveSyncState(input: { health: Pick<HealthRow, "status"> | undefined; declared: boolean; documents: number; source: string }): SyncState {
  // A declared container with documents but no sync record is `unknown`, never `never_synced` with documents.
  const unsynced: SyncState = input.documents > 0 ? "unknown" : "never_synced";
  if (input.health) return HEALTH_STATE[input.health.status] ?? unsynced;
  if (input.declared) return unsynced;
  return PUSH_SOURCES.has(input.source) ? "push" : "undeclared";
}

function policyTier(containerKey: string | null, decl: Declared | undefined, inPolicies: boolean): SourceCatalogEntry["policyTier"] {
  if (containerKey === null) return null;
  return decl?.project ? "project" : inPolicies ? "container" : "tenant_default";
}

/** A source with nothing the caller can read is shown only when its declared level is within the caller's. */
export function visible(row: SourceCoverageRow | undefined, decl: Declared | undefined, level: SourceCatalogCaller["accessLevel"]): boolean {
  if (row !== undefined || decl === undefined) return true;
  const needed = RANK.get(decl.sensitivity);
  const held = RANK.get(level);
  // An unrecognised level on either side hides the source.
  return needed !== undefined && held !== undefined && needed <= held;
}

const coverageFields = (row: SourceCoverageRow | undefined) => ({
  documents: row?.documentCount ?? 0,
  lastIndexedAt: row?.lastIndexedAt ?? null,
  llmEnrichment: row?.llmEnrichment ?? null,
});

const declaredFields = (decl: Declared | undefined) => ({ project: decl?.project ?? null, enabled: decl?.enabled ?? true });

export function syncFields(h: HealthRow | undefined, syncState: SyncState): Pick<SourceCatalogEntry, "lastSyncAt" | "syncState" | "errorClass"> {
  const failed = syncState === "failing" || syncState === "quarantined";
  return { lastSyncAt: h ? latest(h.lastIncrementalAt, h.lastSweepAt) : null, syncState, errorClass: failed ? (h?.errorClass ?? null) : null };
}

function toEntry(a: { row: SourceCoverageRow | undefined; decl: Declared | undefined; health: readonly HealthRow[]; instanceSource: ReadonlyMap<string, string>; inPolicies: boolean }): SourceCatalogEntry {
  const { row, decl } = a;
  const source = (row?.source ?? decl?.source) as string;
  const containerKey = row ? row.containerKey : (decl?.containerKey ?? null);
  const h = decl && containerKey !== null ? pickHealth(a.health, a.instanceSource, source, containerKey) : undefined;
  const cover = coverageFields(row);
  const syncState = resolveSyncState({ health: h, declared: decl !== undefined, documents: cover.documents, source });
  return {
    source,
    label: containerKey ?? source,
    ...declaredFields(decl),
    ...cover,
    ...syncFields(h, syncState),
    policyTier: policyTier(containerKey, decl, a.inPolicies),
  };
}

async function build(deps: SourceCatalogDeps, caller: SourceCatalogCaller, max: number): Promise<SourceCatalogResult> {
  const [coverage, health, instances, projects, policies] = await Promise.all([
    deps.coverage.list({ tenantId: caller.tenantId, accessLevel: caller.accessLevel, viewer: caller.viewer, viewerGroups: caller.viewerGroups, limit: max }),
    deps.health(caller.tenantId),
    deps.instances(),
    deps.projects.enabled ? deps.projects.list(caller.tenantId) : Promise.resolve([] as readonly ProjectWithSources[]),
    deps.containerPolicies.list(caller.tenantId),
  ]);
  const declared = declaredContainers(instances, projects, caller.tenantId);
  // instance -> source, so a sync row can be attached to its (source, container) entry
  const instanceSource = new Map(instances.filter((i) => i.tenantId === caller.tenantId).map((i) => [i.connectorInstance, i.source]));
  const policyKeys = new Set(policies.map((p) => keyOf(p.source, p.containerKey)));
  const covered = new Map<string, SourceCoverageRow>(coverage.rows.map((r) => [keyOf(r.source, r.containerKey), r]));

  const entries: SourceCatalogEntry[] = [];
  for (const k of new Set([...covered.keys(), ...declared.keys()])) {
    const row = covered.get(k);
    const decl = declared.get(k);
    if (!visible(row, decl, caller.accessLevel)) continue;
    entries.push(toEntry({ row, decl, health, instanceSource, inPolicies: policyKeys.has(k) }));
  }
  entries.sort((a, b) => cmp(a.source, b.source) || cmp(a.label, b.label));
  return { sources: entries.slice(0, max), projectsEnabled: deps.projects.enabled, truncated: coverage.truncated || entries.length > max };
}
