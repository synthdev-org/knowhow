// Fakes at this module's ports, shared by unit tests and laws (rule-testing rule 4: fakes only at ports). NOT exported
// from the barrel. The in-memory store enforces the same uniqueness and tenant rules the Postgres store gets from its
// constraints and RLS, so a use-case bug cannot hide behind a lenient fake.

import { randomUUID } from "node:crypto";

import { ProjectNotFoundError, ProjectSourceNotFoundError, ValidationError } from "../domain/errors.js";
import type { GitRepoDiscovery, ProjectStore, RepoInspection } from "../domain/ports.js";
import type { Project, ProjectSource, ProjectWithSources } from "../domain/project.js";
import type { SealedSecret } from "../domain/secrets.js";
import { CodeSourceDescriptor } from "./code-source-descriptor.js";
import type { ProjectsDeps } from "./validation.js";

export class InMemoryProjectStore implements ProjectStore {
  readonly projects = new Map<string, Project>();
  readonly secrets = new Map<string, SealedSecret>();
  readonly sources = new Map<string, ProjectSource>();
  private tick = 0;
  private stamp = () => new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();

  private assertSourceKeyFree(tenantId: string, source: string, key: string, exceptId?: string) {
    for (const s of this.sources.values()) {
      if (s.tenantId === tenantId && s.source === source && s.containerKey === key && s.id !== exceptId) {
        throw new ValidationError("containerKey", "this source is already used by a project", "duplicate");
      }
    }
  }

  private assertNameFree(tenantId: string, name: string, exceptId?: string) {
    for (const p of this.projects.values()) {
      if (p.tenantId === tenantId && p.name.toLowerCase() === name.toLowerCase() && p.id !== exceptId) {
        throw new ValidationError("name", "a project with this name already exists", "duplicate");
      }
    }
  }

  async createProject(input: Parameters<ProjectStore["createProject"]>[0]): Promise<ProjectWithSources> {
    this.assertNameFree(input.tenantId, input.name);
    // all-or-nothing: check every key before inserting anything
    const seen = new Set<string>();
    for (const s of input.sources) {
      this.assertSourceKeyFree(input.tenantId, s.source, s.containerKey);
      const k = `${s.source}\0${s.containerKey}`;
      if (seen.has(k)) throw new ValidationError("containerKey", "this source is already used by a project", "duplicate");
      seen.add(k);
    }
    const now = this.stamp();
    const project: Project = { id: randomUUID(), tenantId: input.tenantId, name: input.name, status: "active", policy: input.policy, createdAt: now, updatedAt: now };
    this.projects.set(project.id, project);
    const sources = input.sources.map((s) => this.insert(project, s));
    return { project, sources };
  }

  private insert(project: Project, s: Parameters<ProjectStore["addSource"]>[2]): ProjectSource {
    const now = this.stamp();
    const { sealedSecret, ...rest } = s;
    const row: ProjectSource = { id: randomUUID(), projectId: project.id, tenantId: project.tenantId, status: "active", createdAt: now, updatedAt: now, ...rest };
    this.sources.set(row.id, row);
    if (sealedSecret) this.secrets.set(row.id, sealedSecret);
    return row;
  }

  private projectOf(tenantId: string, id: string): Project {
    const p = this.projects.get(id);
    if (!p || p.tenantId !== tenantId) throw new ProjectNotFoundError(id);
    return p;
  }

  async updateProject(tenantId: string, projectId: string, patch: Parameters<ProjectStore["updateProject"]>[2]): Promise<Project> {
    const current = this.projectOf(tenantId, projectId);
    if (patch.name !== undefined) this.assertNameFree(tenantId, patch.name, projectId);
    const next: Project = { ...current, ...patch, updatedAt: this.stamp() };
    this.projects.set(projectId, next);
    return next;
  }

  async getProject(tenantId: string, projectId: string): Promise<ProjectWithSources | undefined> {
    const p = this.projects.get(projectId);
    if (!p || p.tenantId !== tenantId) return undefined;
    return { project: p, sources: [...this.sources.values()].filter((s) => s.projectId === projectId && s.tenantId === tenantId) };
  }

  async listProjects(tenantId: string): Promise<readonly ProjectWithSources[]> {
    return [...this.projects.values()]
      .filter((p) => p.tenantId === tenantId)
      .map((project) => ({ project, sources: [...this.sources.values()].filter((s) => s.projectId === project.id) }));
  }

  async addSource(tenantId: string, projectId: string, s: Parameters<ProjectStore["addSource"]>[2]): Promise<ProjectSource> {
    const project = this.projectOf(tenantId, projectId);
    this.assertSourceKeyFree(tenantId, s.source, s.containerKey);
    return this.insert(project, s);
  }

  async updateSource(tenantId: string, projectId: string, sourceId: string, patch: Parameters<ProjectStore["updateSource"]>[3]): Promise<ProjectSource> {
    const cur = this.sources.get(sourceId);
    if (!cur || cur.tenantId !== tenantId || cur.projectId !== projectId) throw new ProjectSourceNotFoundError(sourceId);
    const { sealedSecret, ...rest } = patch;
    const next = { ...cur, ...rest, updatedAt: this.stamp() } as ProjectSource;
    this.sources.set(sourceId, next);
    if (sealedSecret) this.secrets.set(sourceId, sealedSecret);
    return next;
  }

  async removeSource(tenantId: string, projectId: string, sourceId: string): Promise<void> {
    const cur = this.sources.get(sourceId);
    if (!cur || cur.tenantId !== tenantId || cur.projectId !== projectId) throw new ProjectSourceNotFoundError(sourceId);
    this.sources.delete(sourceId);
    this.secrets.delete(sourceId);
  }

  async sourceIdsWithSecret(tenantId: string): Promise<ReadonlySet<string>> {
    return new Set([...this.secrets.keys()].filter((id) => this.sources.get(id)?.tenantId === tenantId));
  }

  async getSourceSecret(tenantId: string, sourceId: string): Promise<SealedSecret | undefined> {
    const s = this.sources.get(sourceId);
    return s && s.tenantId === tenantId ? this.secrets.get(sourceId) : undefined;
  }

  async deleteProject(tenantId: string, projectId: string): Promise<void> {
    this.projectOf(tenantId, projectId);
    this.projects.delete(projectId);
    for (const [id, s] of this.sources) {
      if (s.projectId === projectId) {
        this.sources.delete(id);
        this.secrets.delete(id);
      }
    }
  }

  async listContainerKeys(tenantId: string, source: string): Promise<readonly string[]> {
    return [...this.sources.values()].filter((s) => s.tenantId === tenantId && s.source === source).map((s) => s.containerKey);
  }

  async counts(tenantId: string) {
    return {
      projects: [...this.projects.values()].filter((p) => p.tenantId === tenantId).length,
      sources: [...this.sources.values()].filter((s) => s.tenantId === tenantId).length,
    };
  }
}

/** A tiny fake filesystem: a symlink table over posix paths. Unknown paths do not exist. */
export function fakeRealpath(existing: readonly string[], symlinks: Readonly<Record<string, string>> = {}) {
  const known = new Set(existing);
  return async (p: string): Promise<string> => {
    const normalized = p.replace(/\/+/g, "/").replace(/\/\.\//g, "/");
    // resolve `..` lexically (the real realpath does it after following links; the tests only need the outcome)
    const parts: string[] = [];
    for (const seg of normalized.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    let resolved = `/${parts.join("/")}`;
    for (const [from, to] of Object.entries(symlinks)) {
      if (resolved === from || resolved.startsWith(`${from}/`)) resolved = to + resolved.slice(from.length);
    }
    if (!known.has(resolved)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return resolved;
  };
}

export function fakeDiscovery(repos: Readonly<Record<string, Partial<RepoInspection>>>): Pick<GitRepoDiscovery, "inspect"> {
  return {
    inspect: async (p) => {
      const r = repos[p];
      return r ? { isGitRepo: true, branches: ["main"], currentBranch: "main", ...r } : { isGitRepo: false, branches: [] };
    },
  };
}

/** A descriptor over a fake filesystem with one tenant root `/srv/repos` holding repos `a`, `b` and a non-repo `docs`. */
export function codeDescriptorFixture(extra: { roots?: Record<string, readonly string[]> } = {}) {
  const realpath = fakeRealpath(
    ["/srv/repos", "/srv/repos/a", "/srv/repos/b", "/srv/repos/docs", "/srv/other", "/srv/other/x", "/srv/repos2", "/srv/repos2/y"],
    { "/srv/repos/escape": "/srv/other/x" },
  );
  return new CodeSourceDescriptor({
    allowedRoots: (tenantId) => (extra.roots ?? { "t-1": ["/srv/repos"], "t-2": ["/srv/other"] })[tenantId] ?? [],
    realpath,
    discovery: fakeDiscovery({ "/srv/repos/a": { branches: ["main", "dev"] }, "/srv/repos/b": {}, "/srv/other/x": {}, "/srv/repos2/y": {} }),
    isValidGlob: (g) => !g.includes("[["),
  });
}

/** Records `clear` calls; `failWith` makes the next calls throw. */
export class RecordingContainerPolicyClearer {
  readonly cleared: string[] = [];
  readonly clearOptions: Array<{ readonly restamp?: boolean } | undefined> = [];
  readonly restamped: string[] = [];
  failWith: Error | undefined;
  failRestampWith: Error | undefined;
  /** Fail only re-stamps of these container keys (others succeed). */
  failRestampKeys: ReadonlySet<string> | undefined;
  async clear(tenantId: string, source: string, containerKey: string, options?: { readonly restamp?: boolean }): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.cleared.push(`${tenantId}/${source}/${containerKey}`);
    this.clearOptions.push(options);
  }
  async restamp(tenantId: string, source: string, containerKey: string): Promise<void> {
    if (this.failRestampWith || this.failRestampKeys?.has(containerKey)) throw this.failRestampWith ?? new Error(`re-stamp failed: ${containerKey}`);
    this.restamped.push(`${tenantId}/${source}/${containerKey}`);
  }
}

export function projectsDeps(overrides: Partial<ProjectsDeps> = {}): ProjectsDeps & { store: InMemoryProjectStore } {
  const store = new InMemoryProjectStore();
  return { store, descriptors: new Map([["code", codeDescriptorFixture()]]), reservedKeys: { list: async () => [] }, containerPolicy: new RecordingContainerPolicyClearer(), ...overrides } as ProjectsDeps & {
    store: InMemoryProjectStore;
  };
}
