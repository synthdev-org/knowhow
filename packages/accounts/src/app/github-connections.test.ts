import { describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import {
  CompleteAccountGithubInstall,
  CompleteAccountGithubManifest,
  DisconnectAccountGithub,
  ListAccountGithubConnections,
  ListAccountGithubRepositories,
  StartAccountGithubConnection,
} from "./github-connections.js";

const base = { actingUserId: "u", tenantId: "t", sessionId: "s" };
const admin = { ...base, actingRole: "admin" as const };
const member = { ...base, actingRole: "member" as const };
const admin_ = () => ({
  start: vi.fn(async () => ({ step: "install" as const, installUrl: "u" })),
  completeManifest: vi.fn(async () => ({ installUrl: "u" })),
  completeInstall: vi.fn(async () => ({ id: "c", tenantId: "t", accountLogin: "acme", accountType: "organization" as const, appSlug: "a", status: "connected" as const, createdAt: "x" })),
  list: vi.fn(async () => []),
  disconnect: vi.fn(async () => undefined),
  listRepositories: vi.fn(async () => []),
});

describe("GitHub connection wrappers", () => {
  it("every one refuses a member and never reaches projects/", async () => {
    const a = admin_();
    const auditLog = vi.fn();
    const cases: Array<() => Promise<unknown>> = [
      () => new StartAccountGithubConnection({ admin: a, auditLog }).execute({ ...member, accountLogin: "acme", accountType: "organization" }),
      () => new CompleteAccountGithubManifest({ admin: a }).execute({ ...member, code: "c", state: "s" }),
      () => new CompleteAccountGithubInstall({ admin: a, auditLog }).execute({ ...member, installationId: 1, code: "c", state: "s" }),
      () => new ListAccountGithubConnections({ admin: a }).execute({ actingRole: "member", tenantId: "t" }),
      () => new DisconnectAccountGithub({ admin: a, auditLog }).execute({ ...member, connectionId: "c" }),
      () => new ListAccountGithubRepositories({ admin: a }).execute({ actingRole: "member", tenantId: "t", connectionId: "c" }),
    ];
    for (const run of cases) await expect(run()).rejects.toBeInstanceOf(ForbiddenError);
    for (const fn of Object.values(a)) expect(fn).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it("passes the session id as the state binding and the session's tenant, and audits the writes without any secret", async () => {
    const a = admin_();
    const auditLog = vi.fn();
    await new StartAccountGithubConnection({ admin: a, auditLog }).execute({ ...admin, accountLogin: "acme", accountType: "organization" });
    expect(a.start).toHaveBeenCalledWith({ tenantId: "t", bindingId: "s", accountLogin: "acme", accountType: "organization" });
    await new CompleteAccountGithubInstall({ admin: a, auditLog }).execute({ ...admin, installationId: 5, code: "SECRET", state: "STATE" });
    await new DisconnectAccountGithub({ admin: a, auditLog }).execute({ ...admin, connectionId: "c" });
    expect(auditLog.mock.calls.map((c) => (c[0] as { event: string }).event)).toEqual(["github_connection_started", "github_connection_installed", "github_connection_removed"]);
    expect(JSON.stringify(auditLog.mock.calls)).not.toMatch(/SECRET|STATE/);
  });
});
