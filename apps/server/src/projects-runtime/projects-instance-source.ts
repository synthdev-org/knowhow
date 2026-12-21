// ProjectsConnectorInstanceSource (plan-project-onboarding Phase 3): maps the active project sources to the runtime's
// `ConnectorInstanceConfig`s (A3 key scheme: one instance per project and source type, its containers the project's
// sources of that type). Caches the read for a short TTL (D7) and is invalidated in-process on project writes.
// A failed refresh serves the last cached read (rule 12) and is counted; before any success it rejects, so the runtime
// falls back to env-only instances (Phase 1 cold start).

import type { ConnectorInstanceConfig, ConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { projectInstanceKey, type ProjectSource } from "@knowhow/projects";

export interface ProjectsRuntimeMetrics {
  /** Active project sources the runtime currently sees (gauge). */
  activeSources(count: number): void;
  /** A refresh of the project sources failed (counter). */
  refreshFailed(): void;
  /** Phase 7D: pasted tokens expiring within `PAT_WARNING_DAYS` among the active sources (gauge). */
  patExpiring?(count: number): void;
}

export const PAT_WARNING_DAYS = 14;

/** Active sources whose pasted token expires within the warning window (an already-expired token counts: it is the worst case). */
export function countExpiringPats(sources: readonly ProjectSource[], nowMs: number): number {
  const horizon = nowMs + PAT_WARNING_DAYS * 86_400_000;
  return sources.filter((s) => s.config.auth === "pat" && typeof s.config.patExpiresAt === "string" && Date.parse(s.config.patExpiresAt) <= horizon).length;
}

export const NOOP_PROJECTS_METRICS: ProjectsRuntimeMetrics = { activeSources: () => undefined, refreshFailed: () => undefined };

/** Schedule knobs for DB-created sources; the wizard exposes none of them in v1 (spec-projects.md), so they match the env defaults. */
export interface ProjectSchedule {
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly backfillMaxPagesPerHour: number;
}

export const DEFAULT_PROJECT_SCHEDULE: ProjectSchedule = {
  syncIntervalMs: 15 * 60_000,
  sweepIntervalMs: 24 * 3_600_000,
  backfillMaxPagesPerHour: 60,
};

export interface ProjectsConnectorInstanceSourceDeps {
  readonly listActive: () => Promise<readonly ProjectSource[]>;
  readonly now: () => number;
  readonly ttlMs: number;
  readonly metrics?: ProjectsRuntimeMetrics;
  readonly schedule?: ProjectSchedule;
  /**
   * Source types this process can run. A stored source of any other type (its feature flag was turned off) is not
   * scheduled, so it does not churn in "no configured instance" quarantine (Phase 8, R9). Absent = every type.
   */
  readonly supportedSources?: ReadonlySet<string>;
}

export function toInstanceConfigs(sources: readonly ProjectSource[], schedule: ProjectSchedule): ConnectorInstanceConfig[] {
  const byInstance = new Map<string, ProjectSource[]>();
  for (const s of sources) {
    const key = `${s.tenantId}\0${projectInstanceKey(s.projectId, s.source)}`;
    byInstance.set(key, [...(byInstance.get(key) ?? []), s]);
  }
  return [...byInstance.values()].map((group) => {
    const first = group[0]!;
    return {
      connectorInstance: projectInstanceKey(first.projectId, first.source),
      tenantId: first.tenantId,
      source: first.source,
      // never selected: every container carries its own scopes/tier/sensitivity (same as the env mapping)
      defaultContextDefaults: { scopes: [], trustTier: first.trustTier, sensitivity: first.sensitivity },
      containers: group.map((s) => ({
        containerKey: s.containerKey,
        ...schedule,
        contextDefaultsOverride: { scopes: [...s.scopes], trustTier: s.trustTier, sensitivity: s.sensitivity },
      })),
    };
  });
}

export class ProjectsConnectorInstanceSource implements ConnectorInstanceSource {
  private cached: { readonly sources: readonly ProjectSource[]; readonly at: number } | undefined;
  private inflight: Promise<readonly ProjectSource[]> | undefined;
  /** Bumped by `invalidate()` so a refresh that started before a write never repopulates the cache with pre-write data. */
  private generation = 0;

  constructor(private readonly deps: ProjectsConnectorInstanceSourceDeps) {}

  invalidate(): void {
    this.generation++;
    this.cached = undefined;
    this.inflight = undefined; // a read started before the write must not be joined by later callers
  }

  /** The active project sources, from cache within the TTL. */
  async activeSources(): Promise<readonly ProjectSource[]> {
    if (this.cached && this.deps.now() - this.cached.at < this.deps.ttlMs) return this.cached.sources;
    if (!this.inflight) {
      const p: Promise<readonly ProjectSource[]> = this.refresh().finally(() => {
        if (this.inflight === p) this.inflight = undefined; // only our own: invalidate may have replaced it
      });
      this.inflight = p;
    }
    return this.inflight;
  }

  async list(): Promise<readonly ConnectorInstanceConfig[]> {
    const { supportedSources } = this.deps;
    const active = await this.activeSources();
    return toInstanceConfigs(supportedSources ? active.filter((s) => supportedSources.has(s.source)) : active, this.deps.schedule ?? DEFAULT_PROJECT_SCHEDULE);
  }

  private async refresh(): Promise<readonly ProjectSource[]> {
    const metrics = this.deps.metrics ?? NOOP_PROJECTS_METRICS;
    const generation = this.generation;
    const stale = this.cached;
    try {
      const sources = await this.deps.listActive();
      if (generation === this.generation) this.cached = { sources, at: this.deps.now() };
      metrics.activeSources(sources.length);
      metrics.patExpiring?.(countExpiringPats(sources, this.deps.now()));
      return sources;
    } catch (error) {
      metrics.refreshFailed();
      // eslint-disable-next-line no-console
      console.error("projects: refreshing project sources failed", { stale: stale !== undefined, error });
      if (stale) {
        // Keep serving the stale read for one more TTL: SyncContainer reads this per document, so without this every
        // document during a DB outage would retry the query and log the failure again.
        if (generation === this.generation) this.cached = { sources: stale.sources, at: this.deps.now() };
        return stale.sources;
      }
      throw error;
    }
  }
}
