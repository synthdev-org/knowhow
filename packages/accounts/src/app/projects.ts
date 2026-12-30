// accounts/app's thin authorize-then-delegate wrappers around projects/'s ProjectAdmin port
// (docs/plans/plan-project-onboarding.md Phase 5; spec-accounts.md "Projects management plane"). `read Project` for both
// roles, `manage Project` admin-only. No validation or business logic lives here: projects/'s ProjectAdminService holds all
// write-time validation. tenantId/userId always come from the session, never the caller.
//
// Audit: the repo has no audit-log capability (spec-licensing.md), so each policy-relevant write emits one structured log
// line (actor, tenant, project, previous -> new) through the injectable `auditLog`, the closest available record.
import type { ContainerIndexingPolicyAdmin, ContainerIndexingPolicyInput } from "@knowhow/indexing";
import type {
  AddProjectSourceInput,
  CreateProjectInput,
  Project,
  ProjectAdmin,
  ProjectSource,
  ProjectSourceRuntimeStatus,
  ProjectWithSources,
  PurgeResult,
  UpdateProjectInput,
  UpdateProjectSourceInput,
} from "@knowhow/projects";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { ValidationError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";

export type ProjectAuditLog = (entry: Record<string, unknown>) => void;
// eslint-disable-next-line no-console
const defaultAuditLog: ProjectAuditLog = (entry) => console.log(`accounts: ${String(entry.event)}`, JSON.stringify(entry));

/** Result cap on repo discovery (S7), on top of the adapter's own depth/count/time limits. */
export const MAX_REPO_CANDIDATES = 200;

interface Acting {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
}

const canManage = (role: Role) => assertCan(defineAbilityFor(role), "manage", "Project");
const canRead = (role: Role) => assertCan(defineAbilityFor(role), "read", "Project");

type Deps<K extends keyof ProjectAdmin> = { admin: Pick<ProjectAdmin, K>; auditLog?: ProjectAuditLog };
const audit = (deps: { auditLog?: ProjectAuditLog }, entry: Record<string, unknown>) => {
  (deps.auditLog ?? defaultAuditLog)(entry);
};

export class CreateAccountProject {
  constructor(private readonly deps: Deps<"create">) {}
  async execute(input: Acting & Omit<CreateProjectInput, "tenantId">): Promise<ProjectWithSources> {
    canManage(input.actingRole);
    const created = await this.deps.admin.create({ tenantId: input.tenantId, name: input.name, policy: input.policy, sources: input.sources });
    audit(this.deps, { event: "project_created", userId: input.actingUserId, tenantId: input.tenantId, projectId: created.project.id, previous: null, policy: created.project.policy });
    return created;
  }
}

export class UpdateAccountProject {
  constructor(private readonly deps: Deps<"get" | "update">) {}
  async execute(input: Acting & Omit<UpdateProjectInput, "tenantId">): Promise<Project> {
    canManage(input.actingRole);
    // Only a policy edit needs the previous value for the record.
    const before = input.policy ? (await this.deps.admin.get(input.tenantId, input.projectId)).project.policy : undefined;
    const updated = await this.deps.admin.update({ tenantId: input.tenantId, projectId: input.projectId, name: input.name, policy: input.policy });
    if (input.policy) {
      audit(this.deps, { event: "project_policy_changed", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId, previous: before, policy: updated.policy });
    }
    return updated;
  }
}

export class DisableAccountProject {
  constructor(private readonly deps: Deps<"disable">) {}
  async execute(input: Acting & { projectId: string }): Promise<Project> {
    canManage(input.actingRole);
    const project = await this.deps.admin.disable(input.tenantId, input.projectId);
    audit(this.deps, { event: "project_disabled", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId });
    return project;
  }
}

/** DeleteProject: removes the project and its sources; indexed data stays unless `purge` (irreversible, separately confirmed by the UI). */
export class DeleteAccountProject {
  constructor(private readonly deps: Deps<"delete">) {}
  async execute(input: Acting & { projectId: string; purge?: boolean }): Promise<void> {
    canManage(input.actingRole);
    const purge = input.purge === true;
    await this.deps.admin.delete(input.tenantId, input.projectId, { purge });
    audit(this.deps, { event: "project_deleted", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId, purged: purge });
  }
}

/** PurgeProjectData: disables the project and deletes its indexed documents. Irreversible; idempotent and resumable. */
export class PurgeAccountProjectData {
  constructor(private readonly deps: Deps<"purge">) {}
  async execute(input: Acting & { projectId: string }): Promise<PurgeResult> {
    canManage(input.actingRole);
    const result = await this.deps.admin.purge(input.tenantId, input.projectId);
    audit(this.deps, { event: "project_purged", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId, ...result });
    return result;
  }
}

/** True when a source config carries a pasted credential (`token`). Only the presence is ever recorded, never the value. */
const carriesCredential = (config: Readonly<Record<string, unknown>> | undefined): boolean => typeof config?.token === "string" && config.token !== "";

export class AddAccountProjectSource {
  constructor(private readonly deps: Deps<"addSource">) {}
  async execute(input: Acting & Omit<AddProjectSourceInput, "tenantId">): Promise<ProjectSource> {
    canManage(input.actingRole);
    const added = await this.deps.admin.addSource({
      tenantId: input.tenantId, projectId: input.projectId, source: input.source, config: input.config,
      scopes: input.scopes, trustTier: input.trustTier, sensitivity: input.sensitivity,
    });
    audit(this.deps, { event: "project_source_added", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId, sourceId: added.id, sourceType: added.source, credentialSet: carriesCredential(input.config) });
    return added;
  }
}

export class UpdateAccountProjectSource {
  constructor(private readonly deps: Deps<"updateSource">) {}
  async execute(input: Acting & Omit<UpdateProjectSourceInput, "tenantId">): Promise<ProjectSource> {
    canManage(input.actingRole);
    const updated = await this.deps.admin.updateSource({
      tenantId: input.tenantId, projectId: input.projectId, sourceId: input.sourceId, config: input.config,
      scopes: input.scopes, trustTier: input.trustTier, sensitivity: input.sensitivity, status: input.status,
    });
    audit(this.deps, { event: "project_source_updated", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId, sourceId: input.sourceId, sourceType: updated.source, credentialReplaced: carriesCredential(input.config) });
    return updated;
  }
}

export class RemoveAccountProjectSource {
  constructor(private readonly deps: Deps<"removeSource">) {}
  async execute(input: Acting & { projectId: string; sourceId: string }): Promise<void> {
    canManage(input.actingRole);
    await this.deps.admin.removeSource(input.tenantId, input.projectId, input.sourceId);
    audit(this.deps, { event: "project_source_removed", userId: input.actingUserId, tenantId: input.tenantId, projectId: input.projectId, sourceId: input.sourceId });
  }
}

/** Which of the tenant's sources hold a saved credential (a presence flag for the admin UI). Admin-only, like the config it sits beside. */
export class ListAccountSourcesWithCredential {
  constructor(private readonly deps: Deps<"sourceIdsWithSecret">) {}
  async execute(input: { actingRole: Role; tenantId: string }): Promise<ReadonlySet<string>> {
    if (input.actingRole !== "admin") return new Set();
    return this.deps.admin.sourceIdsWithSecret(input.tenantId);
  }
}

export class ListAccountProjects {
  constructor(private readonly deps: Deps<"list">) {}
  async execute(input: { actingRole: Role; tenantId: string }): Promise<readonly ProjectWithSources[]> {
    canRead(input.actingRole);
    return this.deps.admin.list(input.tenantId);
  }
}

export class GetAccountProject {
  constructor(private readonly deps: Deps<"get">) {}
  async execute(input: { actingRole: Role; tenantId: string; projectId: string }): Promise<ProjectWithSources> {
    canRead(input.actingRole);
    return this.deps.admin.get(input.tenantId, input.projectId);
  }
}

export interface RepoCandidate {
  path: string;
  name: string;
  currentBranch?: string;
}

/** Repos found under the tenant's operator-configured roots (the composition root binds roots + discovery). Admin-only: it walks a filesystem. */
export class ListAccountRepoCandidates {
  constructor(private readonly deps: { discover: (tenantId: string) => Promise<readonly RepoCandidate[]> }) {}
  async execute(input: { actingRole: Role; tenantId: string }): Promise<{ repos: RepoCandidate[]; truncated: boolean }> {
    canManage(input.actingRole);
    const found = await this.deps.discover(input.tenantId);
    return { repos: found.slice(0, MAX_REPO_CANDIDATES).map((r) => ({ path: r.path, name: r.name, currentBranch: r.currentBranch })), truncated: found.length > MAX_REPO_CANDIDATES };
  }
}

export interface SetAccountProjectSourcePolicyInput extends Acting, ContainerIndexingPolicyInput {
  projectId: string;
  sourceId: string;
}

/** A source-level (container) override, edited through indexing's own admin port (Phase 4: projects/ does not duplicate that table). */
export class SetAccountProjectSourcePolicy {
  constructor(
    private readonly deps: {
      admin: Pick<ProjectAdmin, "get">;
      policyAdmin: Pick<ContainerIndexingPolicyAdmin, "get" | "set">;
      auditLog?: ProjectAuditLog;
    },
  ) {}

  async execute(input: SetAccountProjectSourcePolicyInput): Promise<{ stampsPending: boolean }> {
    canManage(input.actingRole);
    if (input.llmEnrichment === undefined && input.layer2Enabled === undefined && input.layer4Enabled === undefined) {
      throw new ValidationError("llmEnrichment", "at least one of llmEnrichment/layer2Enabled/layer4Enabled must be provided");
    }
    // The tenant-scoped get is what proves the source is this tenant's: a foreign id is "not found" here.
    const { sources } = await this.deps.admin.get(input.tenantId, input.projectId);
    const source = sources.find((s) => s.id === input.sourceId);
    if (!source) throw new ValidationError("sourceId", "is not a source of this project");
    const before = await this.deps.policyAdmin.get(input.tenantId, source.source, source.containerKey);
    const { policy, stampsPending } = await this.deps.policyAdmin.set(input.tenantId, source.source, source.containerKey, {
      llmEnrichment: input.llmEnrichment,
      layer2Enabled: input.layer2Enabled,
      layer4Enabled: input.layer4Enabled,
    });
    const view = (p: typeof before) => p && { llmEnrichment: p.llmEnrichment, layer2Enabled: p.layer2Enabled, layer4Enabled: p.layer4Enabled };
    audit(this.deps, {
      event: "project_policy_changed",
      userId: input.actingUserId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceId: input.sourceId,
      previous: view(before),
      policy: view(policy),
    });
    return { stampsPending };
  }
}

export interface ProjectSourceStatusRow {
  projectId: string;
  sourceId: string;
  status: ProjectSourceRuntimeStatus;
  /** GitHub sources only (Phase 7C): the age of the local copy, and why the last fetch failed if it did. */
  mirror?: { fetchedAt?: string; stale: boolean; reason?: string };
}

/** Phase 3's per-source runtime status, composed at the composition root. */
export class GetAccountProjectSourceStatus {
  constructor(private readonly deps: { statuses: { execute(tenantId: string): Promise<readonly ProjectSourceStatusRow[]> } }) {}
  async execute(input: { actingRole: Role; tenantId: string }): Promise<readonly ProjectSourceStatusRow[]> {
    canRead(input.actingRole);
    return this.deps.statuses.execute(input.tenantId);
  }
}
