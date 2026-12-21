// Per-source runtime status for the admin surface (Phase 3; Phase 5 puts an accounts wrapper in front). Composed here,
// at the composition root, because it joins projects/'s rows with the runtime's sync state and the composite's shadowing:
// no module may import another's tables (rule 11).

import { deriveSourceRuntimeStatus, type ProjectSourceRuntimeStatus, type ProjectStore, type SourceHealthInput } from "@knowhow/projects";

import { projectInstanceKey } from "@knowhow/projects";

export interface ProjectSourceStatusDeps {
  readonly store: Pick<ProjectStore, "listProjects">;
  /** connectors/runtime's `ListConnectorHealth.execute`; rows are keyed by (connectorInstance, containerKey). */
  readonly health: (tenantId: string) => Promise<ReadonlyArray<SourceHealthInput & { connectorInstance: string; containerKey: string }>>;
  readonly isShadowed: (claim: { tenantId: string; source: string; containerKey: string }) => boolean;
  readonly runtimeEnabled: boolean;
  /** Is this source type registered in this process? Absent = every type is. A row of an unregistered type shows "unavailable". */
  readonly isSupported?: (source: string) => boolean;
  /** Phase 7C: what the last mirror fetch of a GitHub source did (in-process; absent = none yet or not a GitHub source). */
  readonly mirrorStatus?: (sourceId: string) => MirrorStatus | undefined;
}

export interface MirrorStatus {
  readonly fetchedAt?: string;
  readonly stale: boolean;
  readonly reason?: string;
}

export interface ProjectSourceStatusRow {
  readonly projectId: string;
  readonly sourceId: string;
  readonly status: ProjectSourceRuntimeStatus;
  readonly mirror?: MirrorStatus;
}

export class ListProjectSourceStatuses {
  constructor(private readonly deps: ProjectSourceStatusDeps) {}

  async execute(tenantId: string): Promise<readonly ProjectSourceStatusRow[]> {
    const [projects, health] = await Promise.all([this.deps.store.listProjects(tenantId), this.deps.health(tenantId)]);
    const byKey = new Map(health.map((h) => [`${h.connectorInstance}\0${h.containerKey}`, h]));
    return projects.flatMap(({ project, sources }) =>
      sources.map((s) => ({
        projectId: project.id,
        sourceId: s.id,
        ...(this.deps.mirrorStatus?.(s.id) ? { mirror: this.deps.mirrorStatus(s.id) } : {}),
        status: deriveSourceRuntimeStatus({
          runtimeEnabled: this.deps.runtimeEnabled,
          projectActive: project.status === "active",
          sourceActive: s.status === "active",
          typeAvailable: this.deps.isSupported ? this.deps.isSupported(s.source) : true,
          shadowed: this.deps.isShadowed({ tenantId, source: s.source, containerKey: s.containerKey }),
          health: byKey.get(`${projectInstanceKey(project.id, s.source)}\0${s.containerKey}`),
        }),
      })),
    );
  }
}
