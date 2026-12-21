// The driving port accounts/'s management-plane wrappers (Phase 5) call through; the one narrow door in (rule 14).

import type { ProjectPolicy, ProjectSensitivity, ProjectSource, ProjectSourceStatus, ProjectTrustTier, Project, ProjectWithSources } from "./project.js";

export interface SourceInput {
  readonly source: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly scopes: readonly string[];
  readonly trustTier: ProjectTrustTier;
  readonly sensitivity: ProjectSensitivity;
}

export interface CreateProjectInput {
  readonly tenantId: string;
  readonly name: string;
  readonly policy: ProjectPolicy;
  readonly sources: readonly SourceInput[];
}

export interface UpdateProjectInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly name?: string;
  readonly policy?: ProjectPolicy;
}

export interface AddProjectSourceInput extends SourceInput {
  readonly tenantId: string;
  readonly projectId: string;
}

export interface UpdateProjectSourceInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly sourceId: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly scopes?: readonly string[];
  readonly trustTier?: ProjectTrustTier;
  readonly sensitivity?: ProjectSensitivity;
  readonly status?: ProjectSourceStatus;
}

export interface PurgeResult {
  readonly documentsDeleted: number;
  /** Sources left untouched because their documents are shared with another project's source or have no purger. */
  readonly sourcesSkipped: number;
}

export interface ProjectAdmin {
  create(input: CreateProjectInput): Promise<ProjectWithSources>;
  update(input: UpdateProjectInput): Promise<Project>;
  disable(tenantId: string, projectId: string): Promise<Project>;
  addSource(input: AddProjectSourceInput): Promise<ProjectSource>;
  updateSource(input: UpdateProjectSourceInput): Promise<ProjectSource>;
  removeSource(tenantId: string, projectId: string, sourceId: string): Promise<void>;
  /** Removes the project and its sources; indexed data is kept unless `purge` (then it is purged first, irreversibly). */
  delete(tenantId: string, projectId: string, options?: { readonly purge?: boolean }): Promise<void>;
  /** Disables the project, then deletes its indexed documents; the project stays. Idempotent and resumable. */
  purge(tenantId: string, projectId: string): Promise<PurgeResult>;
  list(tenantId: string): Promise<readonly ProjectWithSources[]>;
  get(tenantId: string, projectId: string): Promise<ProjectWithSources>;
  /** Ids of this tenant's sources holding a sealed credential: a presence flag only, never a value. */
  sourceIdsWithSecret(tenantId: string): Promise<ReadonlySet<string>>;
}
