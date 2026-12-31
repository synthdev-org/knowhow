// HTTP-mapping unit tests for the GitHub routes (plan-project-onboarding.md Phases 7B/7D): real node:http socket, every use
// case faked. Proves routing, that the group is absent (404) unless wired, that the session (never a body) supplies tenant
// and session binding, the redirect targets of the two browser callbacks (fixed, no code/state/token in them), error mapping,
// and that no response shape can carry a secret.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GithubApiError, InstallationRevokedError, ValidationError as ProjectsValidationError, SecretOpenError } from "@knowhow/projects";

import { ForbiddenError } from "../../domain/errors.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";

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


const CONNECTION = { id: "c1", tenantId: "tenant-1", accountLogin: "acme", accountType: "organization" as const, appSlug: "knowhow-acme", installationId: 42, status: "connected" as const, createdAt: "c" };

function githubDeps(overrides: Record<string, unknown> = {}) {
  return {
    startAccountGithubConnection: { execute: vi.fn(async () => ({ step: "register" as const, postUrl: "https://github.com/x", manifest: "{}", state: "s" })) },
    completeAccountGithubManifest: { execute: vi.fn(async () => ({ installUrl: "https://github.com/apps/x/installations/new?state=n" })) },
    completeAccountGithubInstall: { execute: vi.fn(async () => CONNECTION) },
    listAccountGithubConnections: { execute: vi.fn(async () => [CONNECTION]) },
    disconnectAccountGithub: { execute: vi.fn(async () => undefined) },
    listAccountGithubRepositories: { execute: vi.fn(async () => [{ owner: "acme", name: "w", defaultBranch: "main", private: true }]) },
    flags: { app: true, pat: true },
    ...overrides,
  };
}
function projectsWith(github: unknown) {
  const unused = (l: string) => unexercisedUseCase(l);
  return {
    createAccountProject: unused("c"), updateAccountProject: unused("u"), disableAccountProject: unused("d"), deleteAccountProject: unused("del"), purgeAccountProjectData: unused("p"),
    addAccountProjectSource: unused("a"), updateAccountProjectSource: unused("us"), removeAccountProjectSource: unused("r"), listAccountProjects: unused("l"), getAccountProject: unused("g"),
    listAccountRepoCandidates: unused("rc"), setAccountProjectSourcePolicy: unused("sp"), getAccountProjectSourceStatus: unused("st"), github,
  } as never;
}

const ADMIN = { ok: true as const, userId: "user-2", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-2" };

describe("GitHub routes — HTTP mapping", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(github: unknown, session: unknown = ADMIN, cookie = "knowhow_session=tok", extra: Partial<AccountsServerDeps> = {}) {
    const server = createAccountsServer(buildDeps({ resolveSession: { execute: vi.fn(async () => session) } as never, projects: projectsWith(github), ...extra }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    return (method: string, path: string, body?: unknown) => fetch(base + path, { method, redirect: "manual", headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  it("404s every GitHub route when the group is not wired", async () => {
    const call = await start(undefined);
    for (const [m, p] of [["GET", "/api/accounts/github/connections"], ["POST", "/api/accounts/github/connections/start"], ["GET", "/api/accounts/github/setup-callback"], ["DELETE", "/api/accounts/github/connections/c1"]] as const) {
      expect((await call(m, p, m === "POST" ? {} : undefined)).status).toBe(404);
    }
  });

  it("lists connections with the enabled paths and no secret field", async () => {
    const deps = githubDeps();
    const res = await (await start(deps))("GET", "/api/accounts/github/connections");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ appEnabled: true, patEnabled: true, connections: [{ id: "c1", accountLogin: "acme", accountType: "organization", appSlug: "knowhow-acme", status: "connected", createdAt: "c" }] });
    expect(deps.listAccountGithubConnections.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1" });
  });

  it("a PAT-only deployment lists no connections and does not call the use case", async () => {
    const deps = githubDeps({ flags: { app: false, pat: true } });
    const body = await (await (await start(deps))("GET", "/api/accounts/github/connections")).json();
    expect(body).toEqual({ appEnabled: false, patEnabled: true, connections: [] });
    expect(deps.listAccountGithubConnections.execute).not.toHaveBeenCalled();
  });

  it("starts a connection with tenant, user and session binding from the session only", async () => {
    const deps = githubDeps();
    const res = await (await start(deps))("POST", "/api/accounts/github/connections/start", { accountLogin: "acme", accountType: "organization", tenantId: "other", sessionId: "forged" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ step: "register", state: "s" });
    expect(deps.startAccountGithubConnection.execute).toHaveBeenCalledWith({ actingRole: "admin", actingUserId: "user-2", tenantId: "tenant-1", sessionId: "session-2", accountLogin: "acme", accountType: "organization" });
  });

  it("rejects a malformed start body with the field name only", async () => {
    const res = await (await start(githubDeps()))("POST", "/api/accounts/github/connections/start", { accountLogin: "acme", accountType: "enterprise" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "validation_failed", field: "accountType" });
  });

  it("manifest callback redirects to the install page and passes code and state through the use case only", async () => {
    const deps = githubDeps();
    const res = await (await start(deps))("GET", "/api/accounts/github/manifest-callback?code=abc&state=xyz");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://github.com/apps/x/installations/new?state=n");
    expect(deps.completeAccountGithubManifest.execute).toHaveBeenCalledWith({ actingRole: "admin", actingUserId: "user-2", tenantId: "tenant-1", sessionId: "session-2", code: "abc", state: "xyz" });
  });

  it("setup callback records the installation and lands on a fixed UI url with no code, state or id in it", async () => {
    const deps = githubDeps();
    const res = await (await start(deps))("GET", "/api/accounts/github/setup-callback?installation_id=42&setup_action=install&code=SECRETCODE&state=STATE");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/projects?github=connected");
    expect(deps.completeAccountGithubInstall.execute).toHaveBeenCalledWith(expect.objectContaining({ installationId: 42, code: "SECRETCODE", state: "STATE", sessionId: "session-2" }));
  });

  it("a rejected callback (spoofed installation, replayed state) redirects to the error outcome and leaks nothing", async () => {
    const deps = githubDeps({ completeAccountGithubInstall: { execute: vi.fn(async () => { throw new ProjectsValidationError("installation_id", "does not belong to the account"); }) } });
    const res = await (await start(deps))("GET", "/api/accounts/github/setup-callback?installation_id=999&code=SECRETCODE&state=S");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/projects?github=error");
    expect(res.headers.get("location")).not.toMatch(/SECRETCODE|999/);
  });

  it("records each state-changing GitHub callback as one explicit audit event, a rejected one as 400, and never an unauthenticated or non-owner one", async () => {
    const events: Array<{ action: string; status: number; tenantId: string }> = [];
    const audit = { audit: { emitter: { emit: (e: { action: string; status: number; tenantId: string }) => void events.push(e) }, admin: {} as never } };
    const rejecting = githubDeps({ completeAccountGithubInstall: { execute: vi.fn(async () => { throw new ProjectsValidationError("installation_id", "x"); }) } });
    await (await start(githubDeps(), ADMIN, "knowhow_session=tok", audit))("GET", "/api/accounts/github/manifest-callback?code=abc&state=xyz");
    await close?.();
    await (await start(githubDeps(), ADMIN, "knowhow_session=tok", audit))("GET", "/api/accounts/github/setup-callback?installation_id=42&code=c&state=s");
    await close?.();
    await (await start(rejecting, ADMIN, "knowhow_session=tok", audit))("GET", "/api/accounts/github/setup-callback?installation_id=9&code=c&state=s");
    await close?.();
    await (await start(githubDeps(), ADMIN, "knowhow_session=tok", audit))("GET", "/api/accounts/github/setup-callback?setup_action=request&state=S");
    await close?.();
    await (await start(githubDeps(), { ok: false, reason: "unauthenticated" }, "knowhow_session=tok", audit))("GET", "/api/accounts/github/setup-callback?installation_id=1&code=c&state=s");
    expect(events.map((e) => [e.action, e.status, e.tenantId])).toEqual([
      ["integrations.github_app.manifest_callback", 302, "tenant-1"],
      ["integrations.github_app.setup_callback", 302, "tenant-1"],
      ["integrations.github_app.setup_callback", 400, "tenant-1"],
    ]);
  });

  it("records a callback the caller was not allowed to make as 403 denied, like the edge hook, while the browser still gets the error redirect", async () => {
    const events: Array<{ action: string; status: number; outcome: string }> = [];
    const audit = { audit: { emitter: { emit: (e: { action: string; status: number; outcome: string }) => void events.push(e) }, admin: {} as never } };
    const forbidden = () => { throw new ForbiddenError("manage", "Project"); };
    const deps = githubDeps({ completeAccountGithubManifest: { execute: vi.fn(async () => forbidden()) }, completeAccountGithubInstall: { execute: vi.fn(async () => forbidden()) } });
    for (const path of ["/api/accounts/github/manifest-callback?code=abc&state=xyz", "/api/accounts/github/setup-callback?installation_id=42&code=c&state=s"]) {
      await close?.();
      const res = await (await start(deps, ADMIN, "knowhow_session=tok", audit))("GET", path);
      expect(res.status).toBe(302);
    }
    expect(events.map((e) => [e.action, e.status, e.outcome])).toEqual([
      ["integrations.github_app.manifest_callback", 403, "denied"],
      ["integrations.github_app.setup_callback", 403, "denied"],
    ]);
  });

  it("falls back to the error redirect and records that one event as the 400 it became when writing the success redirect throws", async () => {
    const { ServerResponse } = await import("node:http");
    for (const [path, action] of [["/api/accounts/github/manifest-callback?code=abc&state=xyz", "integrations.github_app.manifest_callback"], ["/api/accounts/github/setup-callback?installation_id=42&code=c&state=s", "integrations.github_app.setup_callback"]] as const) {
      const events: Array<{ action: string; status: number }> = [];
      const audit = { audit: { emitter: { emit: (e: { action: string; status: number }) => void events.push(e) }, admin: {} as never } };
      const call = await start(githubDeps(), ADMIN, "knowhow_session=tok", audit);
      const write = vi.spyOn(ServerResponse.prototype, "writeHead").mockImplementationOnce(() => { throw new Error("socket gone"); });

      const res = await call("GET", path);
      write.mockRestore();
      await close?.();
      close = undefined;

      expect(res.headers.get("location")).toBe("/admin/projects?github=error");
      expect(events.map((e) => [e.action, e.status])).toEqual([[action, 400]]);
    }
  });

  it("records one event, as a rejection, and does not throw when even the error redirect cannot be written", async () => {
    const { ServerResponse } = await import("node:http");
    const events: Array<{ action: string; status: number }> = [];
    const audit = { audit: { emitter: { emit: (e: { action: string; status: number }) => void events.push(e) }, admin: {} as never } };
    const call = await start(githubDeps(), ADMIN, "knowhow_session=tok", audit);
    const write = vi.spyOn(ServerResponse.prototype, "writeHead").mockImplementationOnce(() => { throw new Error("a"); }).mockImplementationOnce(() => { throw new Error("b"); });

    await call("GET", "/api/accounts/github/setup-callback?installation_id=42&code=c&state=s").catch(() => undefined);
    write.mockRestore();

    expect(events.map((e) => e.status)).toEqual([400]);
  });

  it("a non-owner's install request is not an error and records nothing", async () => {
    const deps = githubDeps();
    const res = await (await start(deps))("GET", "/api/accounts/github/setup-callback?setup_action=request&state=S");
    expect(res.headers.get("location")).toBe("/admin/projects?github=requested");
    expect(deps.completeAccountGithubInstall.execute).not.toHaveBeenCalled();
  });

  it("sends an unauthenticated callback to the login page, not a JSON error", async () => {
    const res = await (await start(githubDeps(), { ok: false, reason: "unauthenticated" }))("GET", "/api/accounts/github/setup-callback?installation_id=1&code=c&state=s");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/login");
  });

  it("maps a member (forbidden), a revoked installation and a GitHub outage to distinct statuses", async () => {
    const forbidden = githubDeps({ listAccountGithubRepositories: { execute: vi.fn(async () => { throw new ForbiddenError("manage", "Project"); }) } });
    expect((await (await start(forbidden))("GET", "/api/accounts/github/connections/c1/repositories")).status).toBe(403);
    const revoked = githubDeps({ listAccountGithubRepositories: { execute: vi.fn(async () => { throw new InstallationRevokedError(); }) } });
    expect(await (await (await start(revoked))("GET", "/api/accounts/github/connections/c1/repositories")).json()).toEqual({ error: "github_connection_revoked" });
    const down = githubDeps({ listAccountGithubRepositories: { execute: vi.fn(async () => { throw new GithubApiError("unavailable", 502); }) } });
    expect((await (await start(down))("GET", "/api/accounts/github/connections/c1/repositories")).status).toBe(502);
  });

  it("lists repositories and disconnects, scoped to the session's tenant", async () => {
    const deps = githubDeps();
    const call = await start(deps);
    expect(await (await call("GET", "/api/accounts/github/connections/c1/repositories")).json()).toEqual({ repositories: [{ owner: "acme", name: "w", defaultBranch: "main", private: true }] });
    expect(deps.listAccountGithubRepositories.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", connectionId: "c1" });
    expect((await call("DELETE", "/api/accounts/github/connections/c1")).status).toBe(200);
    expect(deps.disconnectAccountGithub.execute).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1", connectionId: "c1" }));
  });

  it("does not treat `start` as a connection id", async () => {
    const call = await start(githubDeps());
    expect((await call("DELETE", "/api/accounts/github/connections/start")).status).toBe(404);
  });
  describe("error and rejection branches", () => {
    const REPOS = "/api/accounts/github/connections/c1/repositories";
    const failing = (error: unknown) => githubDeps({ listAccountGithubRepositories: { execute: vi.fn(async () => { throw error; }) } });

    it("answers a JSON 401 (not a redirect) to an unauthenticated API call, and 401 when the cookie is absent", async () => {
      expect((await (await start(githubDeps(), { ok: false, reason: "unauthenticated" }))("GET", "/api/accounts/github/connections")).status).toBe(401);
      expect((await (await start(githubDeps(), ADMIN, ""))("GET", "/api/accounts/github/connections")).status).toBe(401);
    });

    it("maps a session-resolution crash to 503 without leaking the error", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const server = createAccountsServer(buildDeps({ resolveSession: { execute: async () => { throw new Error("db password leaked"); } } as never, projects: projectsWith(githubDeps()) }));
      await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
      close = server.close;
      const res = await fetch(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/api/accounts/github/connections`, { headers: { cookie: "knowhow_session=tok" } });
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain("leaked");
    });

    it("maps a validation error from the use case to 400 naming only the field", async () => {
      const res = await (await start(failing(new ProjectsValidationError("owner", "bad"))))("GET", REPOS);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "validation_failed", field: "owner" });
    });

    it("maps an unexpected failure to 503 and logs only the name of a secret-open failure", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const res = await (await start(failing(new SecretOpenError("github_pat"))))("GET", REPOS);
      expect(res.status).toBe(503);
      expect(JSON.stringify(spy.mock.calls)).toContain("SecretOpenError");
      expect(JSON.stringify(spy.mock.calls)).not.toContain("could not be opened");
      const other = await (await start(failing(new Error("boom"))))("GET", REPOS);
      expect(other.status).toBe(503);
    });

    it("answers 429 and does not call GitHub when the discovery bucket is empty", async () => {
      const deps = githubDeps();
      const res = await (await start(deps, ADMIN, "knowhow_session=tok", { rateLimiters: { projectDiscovery: { tryConsume: () => false } } }))("GET", REPOS);
      expect(res.status).toBe(429);
      expect(deps.listAccountGithubRepositories.execute).not.toHaveBeenCalled();
    });

    it("start: rejects an oversized body with 413 and maps use-case errors", async () => {
      const start403 = githubDeps({ startAccountGithubConnection: { execute: vi.fn(async () => { throw new ForbiddenError("manage", "Project"); }) } });
      const call = await start(start403);
      expect((await call("POST", "/api/accounts/github/connections/start", { accountLogin: "a", accountType: "user" })).status).toBe(403);
      expect((await call("POST", "/api/accounts/github/connections/start", { accountLogin: "x".repeat(2_000_000), accountType: "user" })).status).toBe(413);
    });

    it("start: unauthenticated gets 401 before the body is read", async () => {
      const res = await (await start(githubDeps(), { ok: false, reason: "unauthenticated" }))("POST", "/api/accounts/github/connections/start", {});
      expect(res.status).toBe(401);
    });

    it("manifest callback: unauthenticated goes to login; a rejected state redirects to the error outcome", async () => {
      expect((await (await start(githubDeps(), { ok: false, reason: "unauthenticated" }))("GET", "/api/accounts/github/manifest-callback?code=c&state=s")).headers.get("location")).toBe("/admin/login");
      const deps = githubDeps({ completeAccountGithubManifest: { execute: vi.fn(async () => { throw new Error("replayed"); }) } });
      const res = await (await start(deps))("GET", "/api/accounts/github/manifest-callback?code=SECRET&state=s");
      expect(res.headers.get("location")).toBe("/admin/projects?github=error");
    });

    it("callbacks drop an over-long code or state instead of forwarding it", async () => {
      const deps = githubDeps();
      await (await start(deps))("GET", `/api/accounts/github/manifest-callback?code=${"a".repeat(600)}&state=ok`);
      expect(deps.completeAccountGithubManifest.execute).toHaveBeenCalledWith(expect.objectContaining({ code: "", state: "ok" }));
    });

    it("disconnect maps a forbidden member to 403 and an unauthenticated caller to 401", async () => {
      const forbidden = githubDeps({ disconnectAccountGithub: { execute: vi.fn(async () => { throw new ForbiddenError("manage", "Project"); }) } });
      expect((await (await start(forbidden))("DELETE", "/api/accounts/github/connections/c1")).status).toBe(403);
      expect((await (await start(githubDeps(), { ok: false, reason: "unauthenticated" }))("DELETE", "/api/accounts/github/connections/c1")).status).toBe(401);
    });

    it("list: a use-case failure maps to its status", async () => {
      const deps = githubDeps({ listAccountGithubConnections: { execute: vi.fn(async () => { throw new ForbiddenError("manage", "Project"); }) } });
      expect((await (await start(deps))("GET", "/api/accounts/github/connections")).status).toBe(403);
    });
  });
});
