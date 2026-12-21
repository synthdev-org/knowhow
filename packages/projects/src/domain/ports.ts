// Ports owned by this module (architecture rule 3). Plain data only (rule 10). Adapters live in `adapters/` here, or in a
// connector module for `GitRepoDiscovery` (structurally satisfied; projects/ never imports a connector module).

import type {
  Project,
  ProjectPolicy,
  ProjectSensitivity,
  ProjectSource,
  ProjectSourceStatus,
  ProjectStatus,
  ProjectTrustTier,
  ProjectWithSources,
} from "./project.js";
import type { RejectionReason } from "./errors.js";
import type { SealedSecret, SecretKind } from "./secrets.js";

export interface NewProjectSource {
  /** Pre-chosen so a secret can be sealed bound to this id before the row exists. */
  readonly id?: string;
  /** A per-source credential (a pasted GitHub token), sealed. Stored with the row in the same transaction. */
  readonly sealedSecret?: SealedSecret;
  readonly source: string;
  readonly containerKey: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly scopes: readonly string[];
  readonly trustTier: ProjectTrustTier;
  readonly sensitivity: ProjectSensitivity;
}

export interface ProjectPatch {
  readonly name?: string;
  readonly policy?: ProjectPolicy;
  readonly status?: ProjectStatus;
}

export interface ProjectSourcePatch {
  /** Replaces the source's sealed credential. */
  readonly sealedSecret?: SealedSecret;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly scopes?: readonly string[];
  readonly trustTier?: ProjectTrustTier;
  readonly sensitivity?: ProjectSensitivity;
  readonly status?: ProjectSourceStatus;
}

/**
 * Sole door to `project` / `project_source` (rule 11). Every method is tenant-scoped. A duplicate project name or a
 * duplicate `(source, containerKey)` is reported as a `ValidationError` (reason `duplicate`) so concurrent creates have
 * exactly one winner; a missing row as `ProjectNotFoundError` / `ProjectSourceNotFoundError`.
 */
export interface ProjectStore {
  /** Project and all its sources in one transaction. */
  createProject(input: {
    tenantId: string;
    name: string;
    policy: ProjectPolicy;
    sources: readonly NewProjectSource[];
  }): Promise<ProjectWithSources>;
  updateProject(tenantId: string, projectId: string, patch: ProjectPatch): Promise<Project>;
  getProject(tenantId: string, projectId: string): Promise<ProjectWithSources | undefined>;
  listProjects(tenantId: string): Promise<readonly ProjectWithSources[]>;
  addSource(tenantId: string, projectId: string, source: NewProjectSource): Promise<ProjectSource>;
  updateSource(tenantId: string, projectId: string, sourceId: string, patch: ProjectSourcePatch): Promise<ProjectSource>;
  removeSource(tenantId: string, projectId: string, sourceId: string): Promise<void>;
  /** Every container key this tenant already uses for `source`, across all projects. */
  listContainerKeys(tenantId: string, source: string): Promise<readonly string[]>;
  counts(tenantId: string): Promise<{ readonly projects: number; readonly sources: number }>;
  /** Removes the project and (by cascade) its sources, nothing else: no indexed data. Missing row: `ProjectNotFoundError`. */
  deleteProject(tenantId: string, projectId: string): Promise<void>;
  /** The source's sealed credential, if it has one. Never part of a `ProjectSource`. */
  getSourceSecret(tenantId: string, sourceId: string): Promise<SealedSecret | undefined>;
  /** Ids of this tenant's sources that hold a sealed credential (a presence flag for the admin UI; never a value). */
  sourceIdsWithSecret(tenantId: string): Promise<ReadonlySet<string>>;
}

/**
 * Opens the credential of one project source for a connector's per-call resolver (Phase 8). The AAD context is built
 * here from `source.source`, so the composition root never rebuilds a `SecretContext`. Throws `SecretOpenError` when
 * the source has no secret or it cannot be opened; the value is returned to the one caller and never stored or logged.
 */
export interface SourceCredentialOpener {
  open(source: { readonly tenantId: string; readonly id: string; readonly source: string }): Promise<string>;
}

export type ProbeOutcome = "ok" | "refused" | "unreachable";

/**
 * A bounded, live check that a credential reaches its target (Phase 8, R13). Implemented in the connector packages and
 * wired at the root. Returns an outcome only, never upstream text, status text or timing detail (no SSRF oracle). The
 * token is plain data in the call (rule 10) and must not be logged by any implementation.
 */
export interface SourceProbe {
  probe(request: { readonly tenantId: string; readonly source: string; readonly target: Readonly<Record<string, unknown>>; readonly token: string }): Promise<ProbeOutcome>;
}

/**
 * After a credential is replaced, asks the runtime to clear the container's quarantine and retry (R14). Backed at the
 * root by `connectors/runtime`'s clear-quarantine and retry use cases. Idempotent; a failure never fails the write.
 */
export interface SyncRetrier {
  retry(tenantId: string, connectorInstance: string, containerKey: string): Promise<void>;
}

/**
 * Read port for the policy tier of the privacy guarantee (plan-project-onboarding.md Phase 4): the policy of the project
 * owning `(source, containerKey)`, whatever the project's or source's status (a disabled project is still bound by its
 * policy). Null = no project owns it. Throws on a read failure; the consumer (indexing's resolver) fails closed on it.
 * `indexing/` owns the matching `ProjectPolicyLookup`; the composition root adapts this to it.
 */
export interface ProjectPolicyReader {
  policyForContainer(tenantId: string, source: string, containerKey: string): Promise<ProjectPolicy | null>;
  /** Containers of every project (any status) whose LLM switch is off. */
  llmOffContainers(tenantId: string): Promise<readonly { source: string; containerKey: string }[]>;
  /** Containers of every project (any status) whose LLM switch is on. */
  llmOnContainers(tenantId: string): Promise<readonly { source: string; containerKey: string }[]>;
}

/**
 * Drops indexing's per-container policy override for a container, so a new project source never inherits a stale one
 * (D15's companion). Backed at the composition root by indexing's container-policy admin port.
 */
export interface ContainerPolicyClearer {
  /** `restamp: false` leaves the documents' LLM stamps untouched (used when removal orphans the container, so it never widens). */
  clear(tenantId: string, source: string, containerKey: string, options?: { readonly restamp?: boolean }): Promise<void>;
  /** Re-stamps a container's documents to its effective policy (after a project policy edit). Throws on failure; safe to repeat. */
  restamp(tenantId: string, source: string, containerKey: string): Promise<void>;
}

/**
 * Drops the runtime's sync-state row for a deleted source (Phase 6), so health does not list a stale container. Backed at
 * the composition root by `connectors/runtime`'s `ForgetContainerSyncState`. Idempotent.
 */
export interface SyncStateForgetter {
  forget(tenantId: string, connectorInstance: string, containerKey: string): Promise<void>;
}

/**
 * Deletes the indexed documents of one project source (Phase 6 purge), through `indexing/`'s ports only (rule 11); one
 * implementation per source type, injected at the composition root. Must be idempotent and delete only documents that
 * belong to `source`: `otherSources` are the tenant's sources of the same type in other projects, so an implementation
 * whose documents are not keyed by container (code: repo label + branch) can skip a source it shares with one of them.
 * Returns how many documents it deleted.
 */
export interface SourceDocumentPurger {
  purge(source: ProjectSource, otherSources: readonly ProjectSource[]): Promise<{ readonly deleted: number; readonly skippedShared: boolean }>;
}

/** What a `SourceTypeDescriptor` is told about the write in progress. */
export interface SourceValidationContext {
  readonly tenantId: string;
  /** Keys already used for this source type by this tenant (store + env-declared + earlier sources of this request). */
  readonly takenKeys: ReadonlySet<string>;
  /** Set on update: the key is kept stable, never re-derived. */
  readonly currentKey?: string;
  /** Set on update: the stored (secret-free) config being replaced. */
  readonly currentConfig?: Readonly<Record<string, unknown>>;
}

export interface ValidatedSourceConfig {
  readonly containerKey: string;
  readonly config: Readonly<Record<string, unknown>>;
  /** A credential the input carried (plaintext, in memory only). The use case seals it; it is never part of `config`. */
  readonly secret?: { readonly kind: SecretKind; readonly value: string };
}

/** Source-type knowledge injected at the composition root (microkernel, like `connectors/runtime`'s registry). */
export interface SourceTypeDescriptor {
  readonly source: string;
  /** Throws `ValidationError`; returns the canonical config to store. */
  validate(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): Promise<ValidatedSourceConfig>;
}

/** Container keys declared in operator env JSON, which win over DB-created ones (D8) and so must never be reused. */
export interface ReservedContainerKeys {
  list(tenantId: string, source: string): Promise<readonly string[]>;
}

export interface DiscoveredRepo {
  /** Canonical absolute path. */
  readonly path: string;
  /** Directory name. */
  readonly name: string;
  readonly currentBranch?: string;
}

export interface RepoInspection {
  readonly isGitRepo: boolean;
  readonly currentBranch?: string;
  readonly branches: readonly string[];
}

export interface DiscoveryLimits {
  readonly maxDepth: number;
  readonly maxRepos: number;
  readonly timeoutMs: number;
}

/** Driven port for git repos on the operator's disks. Implemented in `connectors/code`. */
export interface GitRepoDiscovery {
  /** Repos under `roots` (already canonical), capped by depth, count and time; never follows symlinks. */
  discover(roots: readonly string[], limits?: Partial<DiscoveryLimits>): Promise<readonly DiscoveredRepo[]>;
  /** Is `canonicalPath` the root of a git work tree, and which branches does it have. Never throws for "not a repo". */
  inspect(canonicalPath: string): Promise<RepoInspection>;
}

/**
 * Removes whatever a source keeps outside this module's tables: a GitHub source's local mirror (Phase 7C). Backed at the
 * composition root by `connectors/code`'s mirror. Idempotent; a failure is logged, never fails the removal.
 */
export interface SourceMirrorRemover {
  remove(tenantId: string, sourceId: string, config: Readonly<Record<string, unknown>>): Promise<void>;
}

export interface ProjectsMetrics {
  projectCreated(): void;
  sourceRejected(reason: RejectionReason): void;
  projectDeleted(purged: boolean): void;
  purgedDocuments(count: number): void;
}

export interface ProjectsLogger {
  warn(event: string, fields: Readonly<Record<string, string | number>>): void;
}

export const NOOP_METRICS: ProjectsMetrics = {
  projectCreated: () => undefined,
  sourceRejected: () => undefined,
  projectDeleted: () => undefined,
  purgedDocuments: () => undefined,
};
export const NOOP_LOGGER: ProjectsLogger = { warn: () => undefined };
