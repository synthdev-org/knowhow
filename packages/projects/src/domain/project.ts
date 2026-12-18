// Plain-data entities (architecture rules 4 and 10). Nothing here knows a transport, a DB driver or a connector module.

export type ProjectStatus = "active" | "disabled";
export type ProjectSourceStatus = "active" | "disabled";
export type ProjectTrustTier = 1 | 2 | 3;
export type ProjectSensitivity = "public" | "internal" | "restricted" | "confidential";

/** The project tier of Piece 1's policy contract. `llmEnrichment` is an explicit choice (D9); the layers inherit when absent. */
export interface ProjectPolicy {
  readonly llmEnrichment: boolean;
  readonly layer2Enabled?: boolean;
  readonly layer4Enabled?: boolean;
}

export interface Project {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly status: ProjectStatus;
  readonly policy: ProjectPolicy;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectSource {
  readonly id: string;
  readonly projectId: string;
  readonly tenantId: string;
  /** Source type name, e.g. "code". The registry decides what is known. */
  readonly source: string;
  /** Unique per (tenant, source) across all projects. */
  readonly containerKey: string;
  /** Source-specific config, already canonicalised by the descriptor. Never holds a secret. */
  readonly config: Readonly<Record<string, unknown>>;
  readonly scopes: readonly string[];
  readonly trustTier: ProjectTrustTier;
  readonly sensitivity: ProjectSensitivity;
  readonly status: ProjectSourceStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectWithSources {
  readonly project: Project;
  readonly sources: readonly ProjectSource[];
}

/** D14 / A3: the runtime instance key for DB-created sources; cannot collide with hand-authored env keys. */
export function projectInstanceKey(projectId: string, source: string): string {
  return `project-${projectId}-${source}`;
}
