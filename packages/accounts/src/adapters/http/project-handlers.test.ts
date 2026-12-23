// HTTP-mapping unit tests for the project routes (docs/plans/plan-project-onboarding.md Phase 5): real node:http socket,
// every use case faked — proves routing, session -> use-case input (never a body tenant), error -> status, the 404 when the
// group is not wired (PROJECTS_ENABLED off), the body cap, and the discovery rate limit and result shape.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProjectNotFoundError, ValidationError as ProjectsValidationError } from "@knowhow/projects";

import { ForbiddenError } from "../../domain/errors.js";
import { createAccountsServer, MAX_BODY_BYTES, type AccountsServerDeps } from "./accounts-http-server.js";

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

function buildDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  return {
    registerAccount: unexercisedUseCase("registerAccount"),
    login: unexercisedUseCase("login"),
    logout: unexercisedUseCase("logout"),
    resolveSession: unexercisedUseCase("resolveSession"),
    inviteMember: unexercisedUseCase("inviteMember"),
    acceptInvitation: unexercisedUseCase("acceptInvitation"),
    listMembers: unexercisedUseCase("listMembers"),
    changeRole: unexercisedUseCase("changeRole"),
    removeMember: unexercisedUseCase("removeMember"),
    revokeInvitation: unexercisedUseCase("revokeInvitation"),
    requestPasswordReset: unexercisedUseCase("requestPasswordReset"),
    resetPassword: unexercisedUseCase("resetPassword"),
    issueAccountApiKey: unexercisedUseCase("issueAccountApiKey"),
    listAccountApiKeys: unexercisedUseCase("listAccountApiKeys"),
    revokeAccountApiKey: unexercisedUseCase("revokeAccountApiKey"),
    registerAccountOAuthClient: unexercisedUseCase("registerAccountOAuthClient"),
    listAccountOAuthClients: unexercisedUseCase("listAccountOAuthClients"),
    revokeAccountOAuthClient: unexercisedUseCase("revokeAccountOAuthClient"),
    createAccountWebhookContainer: unexercisedUseCase("createAccountWebhookContainer"),
    updateAccountWebhookContainer: unexercisedUseCase("updateAccountWebhookContainer"),
    disableAccountWebhookContainer: unexercisedUseCase("disableAccountWebhookContainer"),
    issueAccountWebhookToken: unexercisedUseCase("issueAccountWebhookToken"),
    listAccountWebhookTokens: unexercisedUseCase("listAccountWebhookTokens"),
    revokeAccountWebhookToken: unexercisedUseCase("revokeAccountWebhookToken"),
    getAccountWebhookContainerHealth: unexercisedUseCase("getAccountWebhookContainerHealth"),
    listConflicts: unexercisedUseCase("listConflicts"),
    dismissConflict: unexercisedUseCase("dismissConflict"),
    revertResolution: unexercisedUseCase("revertResolution"),
    getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
    getConnectorFailingDocuments: unexercisedUseCase("getConnectorFailingDocuments"),
    getWebhookHealth: unexercisedUseCase("getWebhookHealth"),
    getEnrichmentLayerConfig: unexercisedUseCase("getEnrichmentLayerConfig"),
    updateEnrichmentLayerConfig: unexercisedUseCase("updateEnrichmentLayerConfig"),
    getConfluencePageReport: unexercisedUseCase("getConfluencePageReport"),
    retryAccountConnectorSync: unexercisedUseCase("retryAccountConnectorSync"),
    clearAccountConnectorQuarantine: unexercisedUseCase("clearAccountConnectorQuarantine"),
    redeliverAccountParkedEvents: unexercisedUseCase("redeliverAccountParkedEvents"),
    getLlmUsageSummary: unexercisedUseCase("getLlmUsageSummary"),
    getLlmTotalCost: unexercisedUseCase("getLlmTotalCost"),
    listLlmUsageEntries: unexercisedUseCase("listLlmUsageEntries"),
    exportLlmUsageCsv: { execute: async function* () { throw new Error("not exercised by this test: exportLlmUsageCsv"); } },
    publicSignupEnabled: true,
    getInstallStatus: { execute: async () => ({ claimed: false }) },
    sessionTtlMs: 3_600_000,
    trustedProxyHops: 1,
    ...overrides,
  };
}

const ADMIN_SESSION = { ok: true as const, userId: "user-2", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-2" };
const PROJECT = { id: "p1", tenantId: "tenant-1", name: "Alpha", status: "active" as const, policy: { llmEnrichment: false }, createdAt: "c", updatedAt: "u" };
const SOURCE = { id: "s1", projectId: "p1", tenantId: "tenant-1", source: "code", containerKey: "repo", config: { path: "/srv/repo" }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const, status: "active" as const, createdAt: "c", updatedAt: "u" };
const WITH = { project: PROJECT, sources: [SOURCE] };
const NEW_PROJECT = { name: "Alpha", policy: { llmEnrichment: false }, sources: [{ source: "code", config: { path: "/srv/repo" }, scopes: ["eng"], trustTier: 2, sensitivity: "internal" }] };

function projectDeps(overrides: Record<string, unknown> = {}) {
  return {
    createAccountProject: { execute: vi.fn(async () => WITH) },
    updateAccountProject: { execute: vi.fn(async () => PROJECT) },
    disableAccountProject: { execute: vi.fn(async () => PROJECT) },
    deleteAccountProject: { execute: vi.fn(async () => undefined) },
    purgeAccountProjectData: { execute: vi.fn(async () => ({ documentsDeleted: 3, sourcesSkipped: 0 })) },
    addAccountProjectSource: { execute: vi.fn(async () => SOURCE) },
    updateAccountProjectSource: { execute: vi.fn(async () => SOURCE) },
    removeAccountProjectSource: { execute: vi.fn(async () => undefined) },
    listAccountProjects: { execute: vi.fn(async () => [WITH]) },
    getAccountProject: { execute: vi.fn(async () => WITH) },
    listAccountRepoCandidates: { execute: vi.fn(async () => ({ repos: [{ path: "/srv/repo", name: "repo" }], truncated: false })) },
    setAccountProjectSourcePolicy: { execute: vi.fn(async () => ({ stampsPending: false })) },
    getAccountProjectSourceStatus: { execute: vi.fn(async () => [{ projectId: "p1", sourceId: "s1", status: "healthy" as const }]) },
    ...overrides,
  };
}

describe("project routes — HTTP mapping", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(deps: Partial<AccountsServerDeps>, session: unknown = ADMIN_SESSION) {
    const server = createAccountsServer(buildDeps({ resolveSession: { execute: vi.fn(async () => session) } as never, ...deps }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    return (method: string, path: string, body?: unknown) =>
      fetch(base + path, { method, headers: { cookie: "knowhow_session=tok", "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  }

  it("404s every project route when the group is not wired (PROJECTS_ENABLED off)", async () => {
    const call = await start({});
    for (const [m, p] of [["GET", "/api/accounts/projects"], ["POST", "/api/accounts/projects"], ["GET", "/api/accounts/projects/p1"], ["GET", "/api/accounts/project-repo-candidates"]] as const) {
      expect((await call(m, p, m === "POST" ? NEW_PROJECT : undefined)).status).toBe(404);
    }
  });

  it("401s without a session cookie", async () => {
    const server = createAccountsServer(buildDeps({ projects: projectDeps() }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    expect((await fetch(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/api/accounts/projects`)).status).toBe(401);
  });

  it("creates with the session's identity, never a body tenant, and answers 201 with the project and its sources", async () => {
    const projects = projectDeps();
    const call = await start({ projects });
    const res = await call("POST", "/api/accounts/projects", { ...NEW_PROJECT, tenantId: "evil" });
    expect(res.status).toBe(201);
    expect((await res.json()).project).toMatchObject({ id: "p1", name: "Alpha", sources: [{ id: "s1", containerKey: "repo" }] });
    expect(projects.createAccountProject.execute).toHaveBeenCalledWith(expect.objectContaining({ actingRole: "admin", actingUserId: "user-2", tenantId: "tenant-1", name: "Alpha" }));
    expect(JSON.stringify(projects.createAccountProject.execute.mock.calls[0])).not.toContain("evil");
  });

  it("requires an explicit llmEnrichment choice and at least one source (400, use case untouched)", async () => {
    const projects = projectDeps();
    const call = await start({ projects });
    expect((await call("POST", "/api/accounts/projects", { ...NEW_PROJECT, policy: {} })).status).toBe(400);
    expect((await call("POST", "/api/accounts/projects", { ...NEW_PROJECT, sources: [] })).status).toBe(400);
    expect(projects.createAccountProject.execute).not.toHaveBeenCalled();
  });

  it("rejects an oversized body with 413 and malformed JSON with 400", async () => {
    const call = await start({ projects: projectDeps() });
    expect((await call("POST", "/api/accounts/projects", JSON.stringify({ name: "x".repeat(MAX_BODY_BYTES + 1) }))).status).toBe(413);
    expect((await call("POST", "/api/accounts/projects", "{not json")).status).toBe(400);
  });

  it("maps use-case errors: validation -> 400 with the field only, forbidden -> 403, unknown -> 404, anything else -> 503", async () => {
    const make = (error: unknown) => projectDeps({ createAccountProject: { execute: vi.fn(async () => { throw error; }) } });
    const body = async (error: unknown) => {
      const res = await (await start({ projects: make(error) }))("POST", "/api/accounts/projects", NEW_PROJECT);
      await close?.();
      close = undefined;
      return [res.status, await res.json()];
    };
    expect(await body(new ProjectsValidationError("sources[0].path", "/etc/secret is not inside an allowed folder", "outside_roots"))).toEqual([400, { error: "validation_failed", field: "sources[0].path" }]);
    expect(await body(new ForbiddenError("manage", "Project"))).toEqual([403, { error: "forbidden" }]);
    expect(await body(new ProjectNotFoundError("p9"))).toEqual([404, { error: "not_found" }]);
    expect(await body(new Error("db down /srv/x"))).toEqual([503, { error: "unavailable" }]);
  });

  it("lists projects with each source's runtime status, and degrades (no status) when the status read fails", async () => {
    const call = await start({ projects: projectDeps() });
    expect((await (await call("GET", "/api/accounts/projects")).json()).projects[0].sources[0]).toMatchObject({ id: "s1", runtimeStatus: "healthy" });
    await close?.();
    const degraded = await start({ projects: projectDeps({ getAccountProjectSourceStatus: { execute: async () => { throw new Error("boom"); } } }) });
    const res = await degraded("GET", "/api/accounts/projects/p1");
    expect(res.status).toBe(200);
    expect((await res.json()).project.sources[0].runtimeStatus).toBeUndefined();
  });

  it("shows a member only repo and branch of a source config, never the host path; an admin sees all of it", async () => {
    const source = { ...SOURCE, config: { path: "/srv/repo", repo: "acme/repo", branch: "main" } };
    const deps = projectDeps({ listAccountProjects: { execute: async () => [{ project: PROJECT, sources: [source] }] } });
    const member = await start({ projects: deps }, { ...ADMIN_SESSION, role: "member" as const });
    expect((await (await member("GET", "/api/accounts/projects")).json()).projects[0].sources[0].config).toEqual({ repo: "acme/repo", branch: "main" });
    await close?.();
    const admin = await start({ projects: deps });
    expect((await (await admin("GET", "/api/accounts/projects")).json()).projects[0].sources[0].config).toEqual(source.config);
  });

  it("flags a saved credential for an admin only, as a bare true; absent when nothing is saved or the port is not wired", async () => {
    const withFlag = projectDeps({ listAccountSourcesWithCredential: { execute: vi.fn(async ({ actingRole }: { actingRole: string }) => (actingRole === "admin" ? new Set(["s1"]) : new Set<string>())) } });
    const admin = await start({ projects: withFlag });
    const listed = await (await admin("GET", "/api/accounts/projects")).json();
    expect(listed.projects[0].sources[0].hasCredential).toBe(true);
    expect((await (await admin("POST", "/api/accounts/projects/p1/sources", NEW_PROJECT.sources[0])).json()).source.hasCredential).toBe(true);
    await close?.();
    const member = await start({ projects: withFlag }, { ...ADMIN_SESSION, role: "member" as const });
    expect((await (await member("GET", "/api/accounts/projects")).json()).projects[0].sources[0]).not.toHaveProperty("hasCredential");
    await close?.();
    const unwired = await start({ projects: projectDeps() });
    expect((await (await unwired("GET", "/api/accounts/projects")).json()).projects[0].sources[0]).not.toHaveProperty("hasCredential");
  });

  it("a failing credential-flag read degrades the flag, never the read", async () => {
    const call = await start({ projects: projectDeps({ listAccountSourcesWithCredential: { execute: async () => { throw new Error("db down"); } } }) });
    const res = await call("GET", "/api/accounts/projects");
    expect(res.status).toBe(200);
    expect((await res.json()).projects[0].sources[0]).not.toHaveProperty("hasCredential");
  });

  it("GET /session reports the credentialed source capabilities only when wired", async () => {
    const caps = { confluence: false, slack: true, github: false };
    const call = await start({ projects: projectDeps({ credentialedSources: caps }) });
    expect((await (await call("GET", "/api/accounts/session")).json()).credentialedSources).toEqual(caps);
    await close?.();
    const plain = await start({ projects: projectDeps() });
    expect(await (await plain("GET", "/api/accounts/session")).json()).not.toHaveProperty("credentialedSources");
  });

  it("routes update, disable, add/update/remove source and the source policy with path ids and session identity", async () => {
    const projects = projectDeps();
    const call = await start({ projects });
    expect((await call("PUT", "/api/accounts/projects/p1", { policy: { llmEnrichment: true } })).status).toBe(200);
    expect(projects.updateAccountProject.execute).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", tenantId: "tenant-1", policy: { llmEnrichment: true } }));
    expect((await call("PUT", "/api/accounts/projects/p1", {})).status).toBe(400);
    expect((await call("POST", "/api/accounts/projects/p1/disable")).status).toBe(200);
    expect(projects.disableAccountProject.execute).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1" }));
    expect((await call("POST", "/api/accounts/projects/p1/sources", NEW_PROJECT.sources[0])).status).toBe(201);
    expect((await call("PUT", "/api/accounts/projects/p1/sources/s1", { status: "disabled" })).status).toBe(200);
    expect(projects.updateAccountProjectSource.execute).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", sourceId: "s1", status: "disabled" }));
    expect((await call("DELETE", "/api/accounts/projects/p1/sources/s1")).status).toBe(200);
    expect(projects.removeAccountProjectSource.execute).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", sourceId: "s1" }));
    const policy = await call("PUT", "/api/accounts/projects/p1/sources/s1/policy", { llmEnrichment: false, layer2Enabled: null });
    expect(policy.status).toBe(200);
    expect(await policy.json()).toEqual({ stampsPending: false });
    expect(projects.setAccountProjectSourcePolicy.execute).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", sourceId: "s1", llmEnrichment: false, layer2Enabled: null }));
    expect((await call("PATCH", "/api/accounts/projects/p1")).status).toBe(404);
  });

  it("deletes a project retaining data by default, purges only on ?purge=true, and purge has its own route", async () => {
    const projects = projectDeps();
    const call = await start({ projects });
    expect((await call("DELETE", "/api/accounts/projects/p1")).status).toBe(200);
    expect(projects.deleteAccountProject.execute).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "p1", tenantId: "tenant-1", purge: false }));
    expect((await call("DELETE", "/api/accounts/projects/p1?purge=1")).status).toBe(200);
    expect(projects.deleteAccountProject.execute).toHaveBeenLastCalledWith(expect.objectContaining({ purge: false }));
    expect((await call("DELETE", "/api/accounts/projects/p1?purge=true")).status).toBe(200);
    expect(projects.deleteAccountProject.execute).toHaveBeenLastCalledWith(expect.objectContaining({ purge: true }));
    const purged = await call("POST", "/api/accounts/projects/p1/purge");
    expect(purged.status).toBe(200);
    expect(await purged.json()).toEqual({ documentsDeleted: 3, sourcesSkipped: 0 });
    expect(projects.purgeAccountProjectData.execute).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1", tenantId: "tenant-1" }));
    expect((await call("GET", "/api/accounts/projects/p1/purge")).status).toBe(404);
  });

  it("rate-limits repo discovery per user (429, use case untouched) and passes the capped result through", async () => {
    const projects = projectDeps();
    const consume = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const call = await start({ projects, rateLimiters: { projectDiscovery: { tryConsume: consume } } });
    const ok = await call("GET", "/api/accounts/project-repo-candidates");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ repos: [{ path: "/srv/repo", name: "repo" }], truncated: false });
    expect((await call("GET", "/api/accounts/project-repo-candidates")).status).toBe(429);
    expect(projects.listAccountRepoCandidates.execute).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledWith("project-discovery:tenant-1:user-2");
  });
});
