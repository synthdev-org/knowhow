// Fakes shared by this folder's unit tests and the Phase 3 law (not exported anywhere).
import type { ConnectorInstanceConfig } from "@knowhow/connectors-runtime";
import type { ProjectSource } from "@knowhow/projects";

export const T1 = "11111111-1111-1111-1111-111111111111";
export const T2 = "22222222-2222-2222-2222-222222222222";

export function projectSource(over: Partial<ProjectSource> & { containerKey: string }): ProjectSource {
  return {
    id: `s-${over.containerKey}`,
    projectId: "p1",
    tenantId: T1,
    source: "code",
    config: { path: `/srv/repos/${over.containerKey}`, repo: over.containerKey, branch: "main" },
    scopes: ["eng"],
    trustTier: 2,
    sensitivity: "internal",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

export function envInstance(connectorInstance: string, containerKey: string, source = "code", tenantId = T1, sweepIntervalMs = 1): ConnectorInstanceConfig {
  return {
    connectorInstance,
    tenantId,
    source,
    defaultContextDefaults: { scopes: [], trustTier: 2, sensitivity: "internal" },
    containers: [{ containerKey, syncIntervalMs: 1, sweepIntervalMs, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }],
  };
}

import type { Project, ProjectSource as PS, ProjectStore, ProjectWithSources } from "@knowhow/projects";

/** Minimal in-memory ProjectStore (no uniqueness rules: those are projects/'s own tests); enough to drive the wiring. */
export class FakeProjectStore implements ProjectStore {
  projects: Project[] = [];
  sources: PS[] = [];
  private n = 0;
  private stamp = "2026-01-01T00:00:00.000Z";

  async createProject(input: Parameters<ProjectStore["createProject"]>[0]): Promise<ProjectWithSources> {
    const project: Project = { id: `p${++this.n}`, tenantId: input.tenantId, name: input.name, status: "active", policy: input.policy, createdAt: this.stamp, updatedAt: this.stamp };
    this.projects.push(project);
    const sources = input.sources.map((s): PS => ({ ...s, id: `s${++this.n}`, projectId: project.id, tenantId: input.tenantId, status: "active", createdAt: this.stamp, updatedAt: this.stamp }));
    this.sources.push(...sources);
    return { project, sources };
  }
  async updateProject(tenantId: string, id: string, patch: Parameters<ProjectStore["updateProject"]>[2]): Promise<Project> {
    const i = this.projects.findIndex((p) => p.id === id && p.tenantId === tenantId);
    this.projects[i] = { ...this.projects[i]!, ...patch };
    return this.projects[i]!;
  }
  async updateSource(tenantId: string, projectId: string, id: string, patch: Parameters<ProjectStore["updateSource"]>[3]): Promise<PS> {
    const i = this.sources.findIndex((s) => s.id === id && s.tenantId === tenantId && s.projectId === projectId);
    this.sources[i] = { ...this.sources[i]!, ...patch } as PS;
    return this.sources[i]!;
  }
  async listProjects(tenantId: string): Promise<readonly ProjectWithSources[]> {
    return this.projects.filter((p) => p.tenantId === tenantId).map((project) => ({ project, sources: this.sources.filter((s) => s.projectId === project.id) }));
  }
  async getProject(tenantId: string, id: string) {
    return (await this.listProjects(tenantId)).find((p) => p.project.id === id);
  }
  async addSource(tenantId: string, projectId: string, s: Parameters<ProjectStore["addSource"]>[2]): Promise<PS> {
    const row: PS = { ...s, id: `s${++this.n}`, projectId, tenantId, status: "active", createdAt: this.stamp, updatedAt: this.stamp };
    this.sources.push(row);
    return row;
  }
  async removeSource(_t: string, _p: string, id: string): Promise<void> {
    this.sources = this.sources.filter((s) => s.id !== id);
  }
  async deleteProject(tenantId: string, id: string): Promise<void> {
    this.projects = this.projects.filter((p) => !(p.id === id && p.tenantId === tenantId));
    this.sources = this.sources.filter((s) => s.projectId !== id);
  }
  async listContainerKeys(tenantId: string, source: string) {
    return this.sources.filter((s) => s.tenantId === tenantId && s.source === source).map((s) => s.containerKey);
  }
  async sourceIdsWithSecret() {
    return new Set<string>();
  }
  async getSourceSecret() {
    return undefined;
  }
  async counts(tenantId: string) {
    return { projects: this.projects.filter((p) => p.tenantId === tenantId).length, sources: this.sources.filter((s) => s.tenantId === tenantId).length };
  }
}
