// accounts/app's thin authorize-then-delegate wrappers around projects/'s GithubConnectionAdmin port (plan-project-onboarding.md
// Phase 7B). Admin-only (`manage Project`): connecting GitHub is a management action. No GitHub logic lives here; tenantId and
// the session binding come from the session, never the caller. Each write emits one structured audit line (the repo has no
// audit log, as in projects.ts). Nothing here ever sees or returns a secret.
import type { GithubConnection, GithubConnectionAdmin, GithubRepoSummary, StartConnectionResult } from "@knowhow/projects";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";
import type { ProjectAuditLog } from "./projects.js";

// eslint-disable-next-line no-console
const defaultAuditLog: ProjectAuditLog = (entry) => console.log(`accounts: ${String(entry.event)}`, JSON.stringify(entry));
const canManage = (role: Role) => assertCan(defineAbilityFor(role), "manage", "Project");

interface Acting {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
  /** The admin session id: GitHub's `state` is bound to it. */
  sessionId: string;
}
type Deps<K extends keyof GithubConnectionAdmin> = { admin: Pick<GithubConnectionAdmin, K>; auditLog?: ProjectAuditLog };
const audit = (deps: { auditLog?: ProjectAuditLog }, entry: Record<string, unknown>) => (deps.auditLog ?? defaultAuditLog)(entry);

export class StartAccountGithubConnection {
  constructor(private readonly deps: Deps<"start">) {}
  async execute(input: Acting & { accountLogin: string; accountType: "organization" | "user" }): Promise<StartConnectionResult> {
    canManage(input.actingRole);
    const result = await this.deps.admin.start({ tenantId: input.tenantId, bindingId: input.sessionId, accountLogin: input.accountLogin, accountType: input.accountType });
    audit(this.deps, { event: "github_connection_started", userId: input.actingUserId, tenantId: input.tenantId, account: input.accountLogin, step: result.step });
    return result;
  }
}

export class CompleteAccountGithubManifest {
  constructor(private readonly deps: Deps<"completeManifest">) {}
  async execute(input: Acting & { code: string; state: string }): Promise<{ installUrl: string }> {
    canManage(input.actingRole);
    return this.deps.admin.completeManifest({ tenantId: input.tenantId, bindingId: input.sessionId, code: input.code, state: input.state });
  }
}

export class CompleteAccountGithubInstall {
  constructor(private readonly deps: Deps<"completeInstall">) {}
  async execute(input: Acting & { installationId: number; code: string; state: string }): Promise<GithubConnection> {
    canManage(input.actingRole);
    const connection = await this.deps.admin.completeInstall({ tenantId: input.tenantId, bindingId: input.sessionId, installationId: input.installationId, code: input.code, state: input.state });
    audit(this.deps, { event: "github_connection_installed", userId: input.actingUserId, tenantId: input.tenantId, connectionId: connection.id, account: connection.accountLogin });
    return connection;
  }
}

export class ListAccountGithubConnections {
  constructor(private readonly deps: Deps<"list">) {}
  async execute(input: { actingRole: Role; tenantId: string }): Promise<readonly GithubConnection[]> {
    canManage(input.actingRole);
    return this.deps.admin.list(input.tenantId);
  }
}

export class DisconnectAccountGithub {
  constructor(private readonly deps: Deps<"disconnect">) {}
  async execute(input: Acting & { connectionId: string }): Promise<void> {
    canManage(input.actingRole);
    await this.deps.admin.disconnect(input.tenantId, input.connectionId);
    audit(this.deps, { event: "github_connection_removed", userId: input.actingUserId, tenantId: input.tenantId, connectionId: input.connectionId });
  }
}

export class ListAccountGithubRepositories {
  constructor(private readonly deps: Deps<"listRepositories">) {}
  async execute(input: { actingRole: Role; tenantId: string; connectionId: string }): Promise<readonly GithubRepoSummary[]> {
    canManage(input.actingRole);
    return this.deps.admin.listRepositories(input.tenantId, input.connectionId);
  }
}
