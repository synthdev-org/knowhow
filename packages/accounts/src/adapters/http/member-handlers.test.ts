// docs/plans/plan-management-plane.md WP4's unit test list, driven through
// the real `createAccountsServer` dispatch (fake use cases, no TCP socket) —
// mirrors auth-handlers.test.ts's own harness and rationale: the
// routing/session/rate-limit wiring under test lives partly in
// accounts-http-server.ts's dispatch and partly in member-handlers.ts's
// route functions, so exercising them together through one real server is
// what actually proves the wiring.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, LastAdminError, SsoUnavailableError, ValidationError } from "../../domain/errors.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { SESSION_COOKIE_NAME } from "./session-cookie.js";

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

function fakeDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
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

class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  body = "";
  headersSent = false;

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.body += chunk.toString();
    callback();
  }
}

interface FakeReqOptions {
  url: string;
  method?: string;
  headers?: Record<string, string | string[]>;
  body?: unknown;
  remoteAddress?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const chunks = opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
  const stream = Readable.from(chunks);
  return Object.assign(stream, {
    url: opts.url,
    method: opts.method ?? "GET",
    headers: opts.headers ?? {},
    socket: { remoteAddress: opts.remoteAddress ?? "203.0.113.1" },
  }) as unknown as IncomingMessage;
}

async function dispatch(server: ReturnType<typeof createAccountsServer>["server"], opts: FakeReqOptions): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener(fakeReq(opts), res as unknown as ServerResponse);
  await finished;
  return res;
}

/** Every session-auth route below needs a resolved session — this is the
 * one shared shape every such test's `resolveSession` fake resolves to,
 * mirroring auth-handlers.test.ts's own inline `resolveSession` fakes. */
function fakeResolvedSession(overrides: { userId?: string; tenantId?: string; role?: "admin" | "member"; sessionId?: string } = {}) {
  return {
    execute: vi.fn().mockResolvedValue({
      ok: true,
      userId: overrides.userId ?? "user-1",
      tenantId: overrides.tenantId ?? "tenant-1",
      role: overrides.role ?? "admin",
      sessionId: overrides.sessionId ?? "session-1",
    }),
  };
}

const SESSION_COOKIE_HEADER = { cookie: `${SESSION_COOKIE_NAME}=tok` };

// --- POST /api/accounts/invitations/accept -----------------------------------

describe("POST /api/accounts/invitations/accept", () => {
  it("maps an SSO outage to 503 sso_unavailable", async () => {
    const acceptInvitation = { execute: vi.fn().mockRejectedValue(new SsoUnavailableError()) };
    const { server } = createAccountsServer(fakeDeps({ acceptInvitation }));

    const res = await dispatch(server, { url: "/api/accounts/invitations/accept", method: "POST", body: { token: "t", password: "correct-horse-battery" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "sso_unavailable" });
  });

  it.each([
    ["sso_required", 403],
    ["invalid_or_expired_token", 401],
  ])("answers a refused accept (%s) with %i and no session cookie", async (reason, status) => {
    const acceptInvitation = { execute: vi.fn().mockResolvedValue({ ok: false, reason }) };
    const { server } = createAccountsServer(fakeDeps({ acceptInvitation }));

    const res = await dispatch(server, { url: "/api/accounts/invitations/accept", method: "POST", body: { token: "t", password: "correct-horse-battery" } });

    expect(res.status).toBe(status);
    expect(JSON.parse(res.body)).toEqual({ error: reason });
    expect(res.headers?.["set-cookie"]).toBeUndefined();
  });

  it("answers joined_sign_in_required with 202, no cookie and no session lookup", async () => {
    const acceptInvitation = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "joined_sign_in_required" }) };
    const { server } = createAccountsServer(fakeDeps({ acceptInvitation }));

    const res = await dispatch(server, { url: "/api/accounts/invitations/accept", method: "POST", body: { token: "t", password: "correct-horse-battery" } });

    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ outcome: "joined_sign_in_required" });
    expect(res.headers?.["set-cookie"]).toBeUndefined();
  });

  it("maps the request body to AcceptInvitation's input exactly", async () => {
    const acceptInvitation = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-tok", session: {} }) };
    const resolveSession = fakeResolvedSession({ userId: "user-9", tenantId: "tenant-9", role: "member" });
    const deps = fakeDeps({ acceptInvitation, resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/invitations/accept",
      method: "POST",
      body: { token: "invite-tok", password: "correct-horse-battery" },
    });

    expect(acceptInvitation.execute).toHaveBeenCalledWith({ token: "invite-tok", password: "correct-horse-battery" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ userId: "user-9", tenantId: "tenant-9", role: "member" });
    expect(res.headers?.["set-cookie"]).toContain("knowhow_session=sess-tok");
  });

  it("returns 401 invalid_or_expired_token when AcceptInvitation reports {ok:false}", async () => {
    const acceptInvitation = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "invalid_or_expired_token" }) };
    const deps = fakeDeps({ acceptInvitation });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/invitations/accept",
      method: "POST",
      body: { token: "bad-tok", password: "correct-horse-battery" },
    });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_or_expired_token" });
  });

  it("maps ValidationError to 400 with the offending field", async () => {
    const acceptInvitation = { execute: vi.fn().mockRejectedValue(new ValidationError("password", "too short")) };
    const deps = fakeDeps({ acceptInvitation });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/invitations/accept", method: "POST", body: { token: "t", password: "x" } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "password" });
  });

  it("returns 503 (bounded, no hang) and logs, when AcceptInvitation rejects unexpectedly", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const acceptInvitation = { execute: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const deps = fakeDeps({ acceptInvitation });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/invitations/accept", method: "POST", body: { token: "t", password: "correct-horse-battery" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("logs invitation-accepted / session-created without ever including the raw invitation or session token", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const RAW_INVITE_TOKEN = "invite-tok-super-secret-abc123";
    const RAW_SESSION_TOKEN = "sess-tok-super-secret-xyz789";
    const acceptInvitation = { execute: vi.fn().mockResolvedValue({ ok: true, token: RAW_SESSION_TOKEN, session: {} }) };
    const resolveSession = fakeResolvedSession({ userId: "user-9", tenantId: "tenant-9", role: "member" });
    const deps = fakeDeps({ acceptInvitation, resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/invitations/accept",
      method: "POST",
      body: { token: RAW_INVITE_TOKEN, password: "correct-horse-battery" },
    });

    expect(res.status).toBe(200);
    expect(res.headers?.["set-cookie"]).toContain(`knowhow_session=${RAW_SESSION_TOKEN}`);

    // Neither the raw invitation token submitted in the request body, nor
    // the freshly minted session token, may appear in ANY logged call
    // argument across info/warn/error — mirrors api-key-handlers.test.ts's
    // "raw token exactly once" test for the sibling gap on this route.
    const allLoggedArgs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls];
    for (const args of allLoggedArgs) {
      for (const arg of args) {
        const serialized = JSON.stringify(arg);
        expect(serialized).not.toContain(RAW_INVITE_TOKEN);
        expect(serialized).not.toContain(RAW_SESSION_TOKEN);
      }
    }

    infoSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

// --- POST /api/accounts/password-reset/request --------------------------------

describe("POST /api/accounts/password-reset/request", () => {
  it("maps the request body to RequestPasswordReset's input exactly", async () => {
    const requestPasswordReset = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ requestPasswordReset });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/password-reset/request", method: "POST", body: { email: "a@acme.com" } });

    expect(requestPasswordReset.execute).toHaveBeenCalledWith({ email: "a@acme.com" });
    expect(res.status).toBe(204);
  });

  it("always answers 204 regardless of whether the email exists (RequestPasswordReset resolves void either way)", async () => {
    const requestPasswordReset = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ requestPasswordReset });
    const { server } = createAccountsServer(deps);

    const knownEmail = await dispatch(server, { url: "/api/accounts/password-reset/request", method: "POST", body: { email: "known@acme.com" }, remoteAddress: "10.0.0.1" });
    const unknownEmail = await dispatch(server, {
      url: "/api/accounts/password-reset/request",
      method: "POST",
      body: { email: "unknown@acme.com" },
      remoteAddress: "10.0.0.2",
    });

    expect(knownEmail.status).toBe(204);
    expect(unknownEmail.status).toBe(204);
    expect(knownEmail.body).toBe("");
    expect(unknownEmail.body).toBe("");
  });

  it("returns 503 when RequestPasswordReset rejects unexpectedly (Postgres down)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const requestPasswordReset = { execute: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const deps = fakeDeps({ requestPasswordReset });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/password-reset/request", method: "POST", body: { email: "a@acme.com" } });

    expect(res.status).toBe(503);
    consoleErrorSpy.mockRestore();
  });
});

// --- POST /api/accounts/password-reset/confirm ---------------------------------

describe("POST /api/accounts/password-reset/confirm", () => {
  it("maps the request body to ResetPassword's input exactly", async () => {
    const resetPassword = { execute: vi.fn().mockResolvedValue({ ok: true }) };
    const deps = fakeDeps({ resetPassword });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/password-reset/confirm", method: "POST", body: { token: "reset-tok", newPassword: "correct-horse-battery" } });

    expect(resetPassword.execute).toHaveBeenCalledWith({ token: "reset-tok", newPassword: "correct-horse-battery" });
    expect(res.status).toBe(204);
  });

  it("returns 401 invalid_or_expired_token when ResetPassword reports {ok:false}", async () => {
    const resetPassword = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "invalid_or_expired_token" }) };
    const deps = fakeDeps({ resetPassword });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/password-reset/confirm", method: "POST", body: { token: "bad", newPassword: "correct-horse-battery" } });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_or_expired_token" });
  });

  it("maps ValidationError to 400 with the offending field", async () => {
    const resetPassword = { execute: vi.fn().mockRejectedValue(new ValidationError("newPassword", "too short")) };
    const deps = fakeDeps({ resetPassword });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/password-reset/confirm", method: "POST", body: { token: "t", newPassword: "x" } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "newPassword" });
  });

  it("never logs the raw reset token submitted in the request body", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const RAW_RESET_TOKEN = "reset-tok-super-secret-def456";
    const resetPassword = { execute: vi.fn().mockResolvedValue({ ok: true }) };
    const deps = fakeDeps({ resetPassword });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/password-reset/confirm",
      method: "POST",
      body: { token: RAW_RESET_TOKEN, newPassword: "correct-horse-battery" },
    });

    expect(res.status).toBe(204);

    const allLoggedArgs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls];
    for (const args of allLoggedArgs) {
      for (const arg of args) {
        expect(JSON.stringify(arg)).not.toContain(RAW_RESET_TOKEN);
      }
    }

    infoSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

// --- GET /api/accounts/members -----------------------------------------------

describe("GET /api/accounts/members", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/members" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls ListMembers with the session's actingRole/tenantId and maps MemberSummary[] to MemberDto[] (no tenantId field)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const listMembers = {
      execute: vi.fn().mockResolvedValue([
        { id: "u1", tenantId: "tenant-7", email: "a@acme.com", role: "admin", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      ]),
    };
    const deps = fakeDeps({ resolveSession, listMembers });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members", headers: SESSION_COOKIE_HEADER });

    expect(listMembers.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      members: [{ id: "u1", email: "a@acme.com", role: "admin", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
    });
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14), the faked use case throws it", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const listMembers = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "Member")) };
    const deps = fakeDeps({ resolveSession, listMembers });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });
});

// --- POST /api/accounts/members/invite -----------------------------------------

describe("POST /api/accounts/members/invite", () => {
  it("returns 401 when no session cookie is present (rate limit/body never consulted)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/members/invite", method: "POST", body: { email: "new@acme.com", role: "member" } });

    expect(res.status).toBe(401);
  });

  it("calls InviteMember with actingUserId/actingRole/tenantId from the session and email/role from the body", async () => {
    const resolveSession = fakeResolvedSession({ userId: "user-admin", tenantId: "tenant-7", role: "admin" });
    const inviteMember = { execute: vi.fn().mockResolvedValue({ invitationId: "inv-1" }) };
    const deps = fakeDeps({ resolveSession, inviteMember });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/members/invite",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { email: "new@acme.com", role: "member" },
    });

    expect(inviteMember.execute).toHaveBeenCalledWith({
      actingUserId: "user-admin",
      actingRole: "admin",
      tenantId: "tenant-7",
      email: "new@acme.com",
      role: "member",
    });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ invitationId: "inv-1" });
  });

  it("ignores a caller-supplied tenantId/actingRole in the body, using only the session's own", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "real-tenant", role: "admin" });
    const inviteMember = { execute: vi.fn().mockResolvedValue({ invitationId: "inv-1" }) };
    const deps = fakeDeps({ resolveSession, inviteMember });
    const { server } = createAccountsServer(deps);

    await dispatch(server, {
      url: "/api/accounts/members/invite",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { email: "new@acme.com", role: "member", tenantId: "attacker-tenant", actingRole: "attacker-role" },
    });

    expect(inviteMember.execute).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "real-tenant", actingRole: "admin" }));
  });

  it("maps ForbiddenError to 403 for a member-role session hitting this admin-only route — no adapter-level role check", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const inviteMember = { execute: vi.fn().mockRejectedValue(new ForbiddenError("invite", "Member")) };
    const deps = fakeDeps({ resolveSession, inviteMember });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/members/invite",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { email: "new@acme.com", role: "member" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("refuses a member with 403 without draining the tenant's issuance bucket", async () => {
    const role = { current: "member" as "admin" | "member" };
    const resolveSession = { execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-drain", role: role.current, sessionId: "session-1" })) };
    const inviteMember = { execute: vi.fn().mockResolvedValue({ invitationId: "inv-x" }) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession, inviteMember, now: () => 0 }));
    const post = () => dispatch(server, { url: "/api/accounts/members/invite", method: "POST", headers: SESSION_COOKIE_HEADER, body: { email: "a@acme.com", role: "member" } });

    for (let i = 0; i < 30; i++) {
      expect((await post()).status).toBe(403);
    }
    expect(inviteMember.execute).not.toHaveBeenCalled();

    role.current = "admin";
    for (let i = 0; i < 20; i++) {
      expect((await post()).status).toBe(201);
    }
    expect((await post()).status).toBe(429);
  });

  it("returns 429 once the per-tenant invite bucket (INVITE_TENANT_LIMIT, capacity 20) is exhausted", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-invite", role: "admin" });
    const inviteMember = { execute: vi.fn().mockResolvedValue({ invitationId: "inv-x" }) };
    const deps = fakeDeps({ resolveSession, inviteMember, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/members/invite",
        method: "POST",
        headers: SESSION_COOKIE_HEADER,
        body: { email: `new${i}@acme.com`, role: "member" },
      });
      expect(res.status).toBe(201);
    }

    const exhausted = await dispatch(server, {
      url: "/api/accounts/members/invite",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { email: "one-too-many@acme.com", role: "member" },
    });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
  });

  it("buckets the invite-tenant limit independently per tenant", async () => {
    let now = 0;
    const inviteMember = { execute: vi.fn().mockResolvedValue({ invitationId: "inv-x" }) };
    const deps = fakeDeps({ inviteMember, now: () => now, resolveSession: fakeResolvedSession({ tenantId: "tenant-a", role: "admin" }) });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: "/api/accounts/members/invite", method: "POST", headers: SESSION_COOKIE_HEADER, body: { email: `a${i}@acme.com`, role: "member" } });
      expect(res.status).toBe(201);
    }
    const tenantAExhausted = await dispatch(server, { url: "/api/accounts/members/invite", method: "POST", headers: SESSION_COOKIE_HEADER, body: { email: "overflow@acme.com", role: "member" } });
    expect(tenantAExhausted.status).toBe(429);

    // A different resolved session (different tenant) still has a fresh bucket.
    deps.resolveSession = fakeResolvedSession({ tenantId: "tenant-b", role: "admin" });
    const tenantBRes = await dispatch(server, { url: "/api/accounts/members/invite", method: "POST", headers: SESSION_COOKIE_HEADER, body: { email: "fresh@acme.com", role: "member" } });
    expect(tenantBRes.status).toBe(201);
  });
});

// --- PATCH /api/accounts/members/{userId}/role -----------------------------------

describe("PATCH /api/accounts/members/{userId}/role", () => {
  it("calls ChangeRole with actingRole/tenantId from the session and targetUserId from the path", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const changeRole = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, changeRole });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members/user-42/role", method: "PATCH", headers: SESSION_COOKIE_HEADER, body: { role: "admin" } });

    expect(changeRole.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", targetUserId: "user-42", newRole: "admin" });
    expect(res.status).toBe(204);
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const changeRole = { execute: vi.fn().mockRejectedValue(new ForbiddenError("changeRole", "Member")) };
    const deps = fakeDeps({ resolveSession, changeRole });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members/user-42/role", method: "PATCH", headers: SESSION_COOKIE_HEADER, body: { role: "admin" } });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("maps LastAdminError to 409", async () => {
    const changeRole = { execute: vi.fn().mockRejectedValue(new LastAdminError("tenant-1")) };
    const deps = fakeDeps({ resolveSession: fakeResolvedSession(), changeRole });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members/user-42/role", method: "PATCH", headers: SESSION_COOKIE_HEADER, body: { role: "member" } });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "last_admin" });
  });

  it("logs the role-changed audit event with the exact documented shape", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const changeRole = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, changeRole });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/members/user-42/role", method: "PATCH", headers: SESSION_COOKIE_HEADER, body: { role: "admin" } });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: member role changed", { tenantId: "tenant-1", targetUserId: "user-42", newRole: "admin" });
    consoleInfoSpy.mockRestore();
  });
});

// --- DELETE /api/accounts/members/{userId} --------------------------------------

describe("DELETE /api/accounts/members/{userId}", () => {
  it("calls RemoveMember with actingRole/tenantId from the session and targetUserId from the path", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const removeMember = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, removeMember });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members/user-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(removeMember.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", targetUserId: "user-42" });
    expect(res.status).toBe(204);
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const removeMember = { execute: vi.fn().mockRejectedValue(new ForbiddenError("remove", "Member")) };
    const deps = fakeDeps({ resolveSession, removeMember });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members/user-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("maps LastAdminError to 409", async () => {
    const removeMember = { execute: vi.fn().mockRejectedValue(new LastAdminError("tenant-1")) };
    const deps = fakeDeps({ resolveSession: fakeResolvedSession(), removeMember });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/members/user-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "last_admin" });
  });

  it("logs the member-removed audit event with the exact documented shape", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const removeMember = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, removeMember });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/members/user-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: member removed", { tenantId: "tenant-1", targetUserId: "user-42" });
    consoleInfoSpy.mockRestore();
  });
});

// --- DELETE /api/accounts/invitations/{invitationId} ----------------------------

describe("DELETE /api/accounts/invitations/{invitationId}", () => {
  it("calls RevokeInvitation with actingRole/tenantId from the session and invitationId from the path", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeInvitation = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeInvitation });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/invitations/inv-99", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(revokeInvitation.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", invitationId: "inv-99" });
    expect(res.status).toBe(204);
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const revokeInvitation = { execute: vi.fn().mockRejectedValue(new ForbiddenError("invite", "Member")) };
    const deps = fakeDeps({ resolveSession, revokeInvitation });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/invitations/inv-99", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("logs the invitation-revoked audit event with the exact documented shape", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeInvitation = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeInvitation });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/invitations/inv-99", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: invitation revoked", { tenantId: "tenant-1", invitationId: "inv-99" });
    consoleInfoSpy.mockRestore();
  });
});
