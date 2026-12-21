// The eight use cases of spec-projects.md, composed behind `ProjectAdmin`. Holds no authorization logic: accounts/app's
// wrappers CASL-gate a caller before reaching here (S4). Every write validates before it touches the store.

import { ProjectNotFoundError, ProjectSourceNotFoundError, ValidationError } from "../domain/errors.js";
import type { AddProjectSourceInput, CreateProjectInput, ProjectAdmin, PurgeResult, UpdateProjectInput, UpdateProjectSourceInput } from "../domain/project-admin.js";
import { projectInstanceKey, type Project, type ProjectSource, type ProjectWithSources } from "../domain/project.js";
import { NOOP_LOGGER, NOOP_METRICS } from "../domain/ports.js";
import {
  assertWithinCeilings,
  buildSource,
  descriptorFor,
  recordRejection,
  sealSecret,
  takenKeysFor,
  validateContextFields,
  validateName,
  validatePolicy,
  type ProjectsDeps,
} from "./validation.js";

export type ProjectAdminServiceDeps = ProjectsDeps;

/** A store-reported duplicate container key is a rejected source too (the concurrent-create loser). */
function noteStoreRejection(deps: ProjectsDeps, error: unknown): never {
  if (error instanceof ValidationError && error.field !== "name") recordRejection(deps, error);
  throw error;
}

export class ProjectAdminService implements ProjectAdmin {
  constructor(private readonly deps: ProjectAdminServiceDeps) {}

  /** CreateProject: project + N sources, atomically; at least one source (R2). */
  async create(input: CreateProjectInput): Promise<ProjectWithSources> {
    const name = validateName(input.name);
    const policy = validatePolicy(input.policy);
    if (!Array.isArray(input.sources) || input.sources.length === 0) throw new ValidationError("sources", "must contain at least one source");
    await assertWithinCeilings(this.deps, input.tenantId, 1, input.sources.length);

    const taken = new Map<string, Set<string>>();
    const sources = [];
    for (const [i, source] of input.sources.entries()) {
      try {
        sources.push(await buildSource(this.deps, input.tenantId, source, taken));
      } catch (error) {
        throw error instanceof ValidationError ? error.prefixed(`sources[${i}]`) : error;
      }
    }
    try {
      const created = await this.deps.store.createProject({ tenantId: input.tenantId, name, policy, sources });
      await this.clearStaleOverrides(input.tenantId, created.sources);
      (this.deps.metrics ?? NOOP_METRICS).projectCreated();
      return created;
    } catch (error) {
      return noteStoreRejection(this.deps, error);
    }
  }

  /**
   * Phase 4: a new source never inherits an older container override (from Piece 1 use or a previous owner of the key).
   * Runs after the commit: the resolver's narrow-only rule (D15) already stops a stale row widening the project policy, so
   * a failure here leaves a safe state and surfaces as an error for the admin to retry.
   */
  private async clearStaleOverrides(tenantId: string, sources: readonly ProjectSource[]): Promise<void> {
    for (const s of sources) await this.deps.containerPolicy.clear(tenantId, s.source, s.containerKey);
  }

  async update(input: UpdateProjectInput): Promise<Project> {
    const patch = {
      ...(input.name !== undefined ? { name: validateName(input.name) } : {}),
      ...(input.policy !== undefined ? { policy: validatePolicy(input.policy) } : {}),
    };
    if (patch.policy === undefined) return this.deps.store.updateProject(input.tenantId, input.projectId, patch);
    const { sources } = await this.get(input.tenantId, input.projectId);
    const updated = await this.deps.store.updateProject(input.tenantId, input.projectId, patch);
    // The persisted llm_enrichment stamp must follow the policy (fail-closed): new ingests are already protected by the committed
    // row, so a failure here only leaves old rows pending. Runs on every policy edit, not only a change, so a re-save resumes it.
    // Attempt every source, so one failing source cannot leave the later ones stamped on; then report all failures.
    const failures: unknown[] = [];
    for (const s of sources) {
      try {
        await this.deps.containerPolicy.restamp(input.tenantId, s.source, s.containerKey);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `re-stamp failed for ${failures.length} of ${sources.length} sources`);
    return updated;
  }

  /** Idempotent: disabling a disabled project succeeds. */
  async disable(tenantId: string, projectId: string): Promise<Project> {
    return this.deps.store.updateProject(tenantId, projectId, { status: "disabled" });
  }

  async addSource(input: AddProjectSourceInput): Promise<ProjectSource> {
    await this.get(input.tenantId, input.projectId);
    await assertWithinCeilings(this.deps, input.tenantId, 0, 1);
    const source = await buildSource(this.deps, input.tenantId, input, new Map());
    try {
      const added = await this.deps.store.addSource(input.tenantId, input.projectId, source);
      await this.clearStaleOverrides(input.tenantId, [added]);
      return added;
    } catch (error) {
      return noteStoreRejection(this.deps, error);
    }
  }

  async updateSource(input: UpdateProjectSourceInput): Promise<ProjectSource> {
    const { sources } = await this.get(input.tenantId, input.projectId);
    const existing = sources.find((s) => s.id === input.sourceId);
    if (!existing) throw new ProjectSourceNotFoundError(input.sourceId);
    if (input.status !== undefined && input.status !== "active" && input.status !== "disabled") {
      throw new ValidationError("status", "must be active or disabled");
    }

    let config: Readonly<Record<string, unknown>> | undefined;
    let sealedSecret: Awaited<ReturnType<typeof sealSecret>> | undefined;
    if (input.config !== undefined) {
      try {
        const taken = await takenKeysFor(this.deps, input.tenantId, existing.source);
        const validated = await descriptorFor(this.deps, existing.source).validate(input.config, {
          tenantId: input.tenantId,
          takenKeys: taken,
          currentKey: existing.containerKey,
          currentConfig: existing.config,
        });
        config = validated.config;
        if (validated.secret) sealedSecret = await sealSecret(this.deps, input.tenantId, existing.id, validated.secret);
      } catch (error) {
        if (error instanceof ValidationError) recordRejection(this.deps, error, input.config);
        throw error;
      }
    }
    const context = validateContextFields(input, false);
    const updated = await this.deps.store.updateSource(input.tenantId, input.projectId, input.sourceId, {
      ...context,
      ...(config ? { config } : {}),
      ...(sealedSecret ? { sealedSecret } : {}),
      ...(input.status ? { status: input.status } : {}),
    });
    // A replaced credential must not leave the source quarantined (R14). Best effort: the write already succeeded.
    if (sealedSecret && this.deps.retrier) {
      try {
        await this.deps.retrier.retry(input.tenantId, projectInstanceKey(existing.projectId, existing.source), existing.containerKey);
      } catch {
        (this.deps.logger ?? NOOP_LOGGER).warn("project_source_retry_failed", { source: existing.source });
      }
    }
    return updated;
  }

  /** A project keeps at least one source (R2): remove the project's last source by disabling the project instead. */
  async removeSource(tenantId: string, projectId: string, sourceId: string): Promise<void> {
    const { sources } = await this.get(tenantId, projectId);
    if (!sources.some((s) => s.id === sourceId)) throw new ProjectSourceNotFoundError(sourceId);
    if (sources.length === 1) throw new ValidationError("sourceId", "a project must keep at least one source");
    await this.deps.store.removeSource(tenantId, projectId, sourceId);
    await this.cleanupRemoved(tenantId, sources.filter((s) => s.id === sourceId));
  }

  /**
   * Phase 6: a removed source takes its container-policy row (no stale override for the next owner of the key) and its
   * sync-state row (no stale health row) with it. Runs after the commit, so a failure is logged and counted by the caller's
   * logger, not thrown: the removal stands, and a leftover override can only narrow (D15), never widen.
   */
  private async cleanupRemoved(tenantId: string, sources: readonly ProjectSource[]): Promise<void> {
    const logger = this.deps.logger ?? NOOP_LOGGER;
    for (const s of sources) {
      const steps: Array<[string, () => Promise<void> | undefined]> = [
        // restamp:false: the project no longer owns the container, so re-stamping would widen to the tenant default.
        ["container_policy", () => this.deps.containerPolicy.clear(tenantId, s.source, s.containerKey, { restamp: false })],
        ["sync_state", () => this.deps.syncState?.forget(tenantId, projectInstanceKey(s.projectId, s.source), s.containerKey)],
        ["mirror", () => this.deps.mirrors?.remove(tenantId, s.id, s.config)],
      ];
      for (const [what, run] of steps) {
        try {
          await run();
        } catch (error) {
          logger.warn("project_cleanup_failed", { what, source: s.source, error: error instanceof Error ? error.name : "error" });
        }
      }
    }
  }

  /** DeleteProject: project + sources go, indexed data stays unless `purge` (D11). A failed purge leaves the project in place to re-run. */
  async delete(tenantId: string, projectId: string, options: { readonly purge?: boolean } = {}): Promise<void> {
    const purge = options.purge === true;
    const { sources } = await this.get(tenantId, projectId);
    if (purge) await this.purge(tenantId, projectId);
    await this.deps.store.deleteProject(tenantId, projectId);
    await this.cleanupRemoved(tenantId, sources);
    (this.deps.metrics ?? NOOP_METRICS).projectDeleted(purge);
  }

  /**
   * PurgeProjectData: stops syncing first (so nothing re-indexes behind us), then deletes every indexed document of each
   * source through its purger. Idempotent: a re-run lists what is left. Not reversible.
   */
  async purge(tenantId: string, projectId: string): Promise<PurgeResult> {
    const { project, sources } = await this.get(tenantId, projectId);
    if (project.status !== "disabled") await this.deps.store.updateProject(tenantId, projectId, { status: "disabled" });
    const everyOther = (await this.deps.store.listProjects(tenantId)).filter((p) => p.project.id !== projectId).flatMap((p) => p.sources);
    const metrics = this.deps.metrics ?? NOOP_METRICS;
    let documentsDeleted = 0;
    let sourcesSkipped = 0;
    for (const source of sources) {
      const purger = this.deps.purgers?.get(source.source);
      if (!purger) {
        sourcesSkipped++;
        continue;
      }
      const result = await purger.purge(source, everyOther.filter((o) => o.source === source.source));
      documentsDeleted += result.deleted;
      if (result.skippedShared) sourcesSkipped++;
      metrics.purgedDocuments(result.deleted);
    }
    return { documentsDeleted, sourcesSkipped };
  }

  list(tenantId: string): Promise<readonly ProjectWithSources[]> {
    return this.deps.store.listProjects(tenantId);
  }

  sourceIdsWithSecret(tenantId: string): Promise<ReadonlySet<string>> {
    return this.deps.store.sourceIdsWithSecret(tenantId);
  }

  async get(tenantId: string, projectId: string): Promise<ProjectWithSources> {
    const found = await this.deps.store.getProject(tenantId, projectId);
    if (!found) throw new ProjectNotFoundError(projectId);
    return found;
  }
}
