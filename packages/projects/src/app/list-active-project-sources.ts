// ListActiveProjectSources: every source that should be syncing right now, across tenants (the runtime is
// tenant-agnostic). Tenant ids come from a port the composition root backs with tenancy/'s TenantLister; each tenant is
// read through the RLS-scoped store. A tenant whose read fails keeps its last good result (rule 12: an outage never
// stops a running sync) and is reported, never silently dropped.

import type { ProjectStore } from "../domain/ports.js";
import type { ProjectSource } from "../domain/project.js";

export interface ProjectTenantIds {
  list(): Promise<readonly string[]>;
}

export interface ListActiveProjectSourcesDeps {
  readonly store: Pick<ProjectStore, "listProjects">;
  readonly tenants: ProjectTenantIds;
  readonly onTenantError?: (tenantId: string, error: unknown) => void;
}

export class ListActiveProjectSources {
  private readonly lastGood = new Map<string, readonly ProjectSource[]>();

  constructor(private readonly deps: ListActiveProjectSourcesDeps) {}

  async execute(): Promise<readonly ProjectSource[]> {
    const tenantIds = await this.deps.tenants.list();
    const out: ProjectSource[] = [];
    for (const tenantId of tenantIds) {
      let active: readonly ProjectSource[];
      try {
        const projects = await this.deps.store.listProjects(tenantId);
        active = projects.filter((p) => p.project.status === "active").flatMap((p) => p.sources.filter((s) => s.status === "active"));
        this.lastGood.set(tenantId, active);
      } catch (error) {
        this.deps.onTenantError?.(tenantId, error);
        active = this.lastGood.get(tenantId) ?? [];
      }
      out.push(...active);
    }
    return out;
  }
}
