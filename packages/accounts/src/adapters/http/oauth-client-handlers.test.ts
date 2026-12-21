// Unit coverage for the three OAuth-client routes
// (docs/plans/plan-oidc-machine-credentials.md Phase 3), driven through the
// real `createAccountsServer` dispatch (fake use cases, no TCP socket) —
// mirrors api-key-handlers.test.ts's own harness and rationale: the
// routing/session wiring under test lives partly in accounts-http-server.ts's
// dispatch and partly in oauth-client-handlers.ts's route functions, so
// exercising them together through one real server is what actually proves
// the wiring.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../../domain/errors.js";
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

const REGISTER_BODY = { issuer: "https://idp.example.com", clientId: "client-abc", proofToken: "a-real-looking-proof-token", accessLevel: "internal" };

const RECORD = {
  id: "record-1",
  tenantId: "tenant-7",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  accessLevel: "internal" as const,
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

// --- GET /api/accounts/oauth-clients ----------------------------------------

describe("GET /api/accounts/oauth-clients", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients" });

    expect(res.status).toBe(401);
  });

  it("maps OAuthClientRecord to OAuthClientDto with no tenantId and no proofToken field", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const listAccountOAuthClients = { execute: vi.fn().mockResolvedValue([RECORD]) };
    const deps = fakeDeps({ resolveSession, listAccountOAuthClients });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", headers: SESSION_COOKIE_HEADER });

    expect(listAccountOAuthClients.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { oauthClients: Record<string, unknown>[] };
    expect(parsed).toEqual({
      oauthClients: [
        {
          id: "record-1",
          issuer: "https://idp.example.com",
          clientId: "client-abc",
          accessLevel: "internal",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastVerificationError: null,
          lastVerificationErrorAt: null,
        },
      ],
      oauthResolutionEnabled: false,
    });
    for (const oauthClient of parsed.oauthClients) {
      expect(oauthClient).not.toHaveProperty("tenantId");
      expect(oauthClient).not.toHaveProperty("proofToken");
      expect(oauthClient).not.toHaveProperty("updatedAt");
    }
  });

  it("maps a non-null operational-visibility pair through, undefined -> null", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const listAccountOAuthClients = {
      execute: vi.fn().mockResolvedValue([{ ...RECORD, lastVerificationError: "signature invalid", lastVerificationErrorAt: "2026-01-02T00:00:00.000Z" }]),
    };
    const deps = fakeDeps({ resolveSession, listAccountOAuthClients });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", headers: SESSION_COOKIE_HEADER });

    const parsed = JSON.parse(res.body) as { oauthClients: Array<{ lastVerificationError: string | null; lastVerificationErrorAt: string | null }> };
    expect(parsed.oauthClients[0]?.lastVerificationError).toBe("signature invalid");
    expect(parsed.oauthClients[0]?.lastVerificationErrorAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("surfaces oauthResolutionEnabled=true through GET when the composition root has IDENTITY_OAUTH_ENABLED on (code-review finding)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const listAccountOAuthClients = { execute: vi.fn().mockResolvedValue([]) };
    const deps = fakeDeps({ resolveSession, listAccountOAuthClients, oauthResolutionEnabled: true });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", headers: SESSION_COOKIE_HEADER });

    const parsed = JSON.parse(res.body) as { oauthResolutionEnabled: boolean };
    expect(parsed.oauthResolutionEnabled).toBe(true);
  });

  it("defaults oauthResolutionEnabled to false when the composition root omits it (existing fixtures that don't set it stay a safe default)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const listAccountOAuthClients = { execute: vi.fn().mockResolvedValue([]) };
    const deps = fakeDeps({ resolveSession, listAccountOAuthClients });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", headers: SESSION_COOKIE_HEADER });

    const parsed = JSON.parse(res.body) as { oauthResolutionEnabled: boolean };
    expect(parsed.oauthResolutionEnabled).toBe(false);
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const listAccountOAuthClients = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "OAuthClient")) };
    const deps = fakeDeps({ resolveSession, listAccountOAuthClients });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });
});

// --- POST /api/accounts/oauth-clients ---------------------------------------

describe("POST /api/accounts/oauth-clients", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", method: "POST", body: REGISTER_BODY });

    expect(res.status).toBe(401);
  });

  it("calls RegisterAccountOAuthClient with actingRole/tenantId from the session and issuer/clientId/proofToken/accessLevel from the body", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const registerAccountOAuthClient = { execute: vi.fn().mockResolvedValue({ ok: true, record: RECORD }) };
    const deps = fakeDeps({ resolveSession, registerAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", method: "POST", headers: SESSION_COOKIE_HEADER, body: REGISTER_BODY });

    expect(registerAccountOAuthClient.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      issuer: REGISTER_BODY.issuer,
      clientId: REGISTER_BODY.clientId,
      proofToken: REGISTER_BODY.proofToken,
      accessLevel: REGISTER_BODY.accessLevel,
    });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({
      oauthClient: {
        id: "record-1",
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        accessLevel: "internal",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastVerificationError: null,
        lastVerificationErrorAt: null,
      },
      oauthResolutionEnabled: false,
    });
  });

  it("surfaces oauthResolutionEnabled=true on a successful register response, not just GET (code-review finding: a direct-API caller that never re-lists got no warning at all)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const registerAccountOAuthClient = { execute: vi.fn().mockResolvedValue({ ok: true, record: RECORD }) };
    const deps = fakeDeps({ resolveSession, registerAccountOAuthClient, oauthResolutionEnabled: true });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", method: "POST", headers: SESSION_COOKIE_HEADER, body: REGISTER_BODY });

    const parsed = JSON.parse(res.body) as { oauthResolutionEnabled: boolean };
    expect(parsed.oauthResolutionEnabled).toBe(true);
  });

  it("rejects a request missing proofToken with 400 invalid_argument, before touching the port", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const registerAccountOAuthClient = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, registerAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/oauth-clients",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { issuer: REGISTER_BODY.issuer, clientId: REGISTER_BODY.clientId, accessLevel: REGISTER_BODY.accessLevel },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(registerAccountOAuthClient.execute).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "unreachable" as const, expectedStatus: 400, expectedBody: { error: "unreachable", field: "issuer" } },
    { reason: "host_not_allowed" as const, expectedStatus: 400, expectedBody: { error: "host_not_allowed", field: "issuer" } },
    { reason: "malformed_document" as const, expectedStatus: 400, expectedBody: { error: "malformed_document", field: "issuer" } },
    { reason: "proof_token_invalid" as const, expectedStatus: 400, expectedBody: { error: "proof_token_invalid", field: "proofToken" } },
    { reason: "conflict" as const, expectedStatus: 409, expectedBody: { error: "conflict" } },
  ])("maps the typed registration-failure reason $reason to its own distinct wire error", async ({ reason, expectedStatus, expectedBody }) => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const registerAccountOAuthClient = { execute: vi.fn().mockResolvedValue({ ok: false, reason }) };
    const deps = fakeDeps({ resolveSession, registerAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", method: "POST", headers: SESSION_COOKIE_HEADER, body: REGISTER_BODY });

    expect(res.status).toBe(expectedStatus);
    expect(JSON.parse(res.body)).toEqual(expectedBody);
  });

  it("logs no console line for register outcomes — identity/app's RegisterOAuthClient already logs, this layer must not double-log", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const registerAccountOAuthClient = { execute: vi.fn().mockResolvedValue({ ok: true, record: RECORD }) };
    const deps = fakeDeps({ resolveSession, registerAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/oauth-clients", method: "POST", headers: SESSION_COOKIE_HEADER, body: REGISTER_BODY });

    expect(infoSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("maps ForbiddenError to 403 for a member-role session hitting this admin-only route — no adapter-level role check", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const registerAccountOAuthClient = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "OAuthClient")) };
    const deps = fakeDeps({ resolveSession, registerAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients", method: "POST", headers: SESSION_COOKIE_HEADER, body: REGISTER_BODY });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });
});

// --- DELETE /api/accounts/oauth-clients/{id} --------------------------------

describe("DELETE /api/accounts/oauth-clients/{id}", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients/record-1", method: "DELETE" });

    expect(res.status).toBe(401);
  });

  it("calls RevokeAccountOAuthClient with actingRole/tenantId from the session and id from the path, returning 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountOAuthClient = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients/record-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(revokeAccountOAuthClient.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", id: "record-42" });
    expect(res.status).toBe(204);
  });

  it("is idempotent: revoking an unknown/already-revoked id still resolves void and returns 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountOAuthClient = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const first = await dispatch(server, { url: "/api/accounts/oauth-clients/never-registered", method: "DELETE", headers: SESSION_COOKIE_HEADER });
    const second = await dispatch(server, { url: "/api/accounts/oauth-clients/never-registered", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(revokeAccountOAuthClient.execute).toHaveBeenCalledTimes(2);
  });

  it("logs exactly {id} on successful revoke — no extra fields", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountOAuthClient = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients/record-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(204);
    expect(infoSpy).toHaveBeenCalledWith("accounts: oauth client revoked", { id: "record-42" });
  });

  it("maps ForbiddenError to 403 for a member-role session — NOT logged (code-review finding: aligned with api-key-handlers.ts's/webhook-token-handlers.ts's respondForUseCaseError, which only logs at 503; an ordinary 403 is routine, expected authz enforcement)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolveSession = fakeResolvedSession({ role: "member" });
    const revokeAccountOAuthClient = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "OAuthClient")) };
    const deps = fakeDeps({ resolveSession, revokeAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients/record-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("returns 503 and logs a warn with reason:'unavailable' when the port rejects with a genuine adapter/DB error", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountOAuthClient = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession, revokeAccountOAuthClient });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/oauth-clients/record-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(warnSpy).toHaveBeenCalledWith("accounts: oauth client revoke failed", { id: "record-42", reason: "unavailable" });
    // The revoke handler's own single-warn convention (this file's header
    // comment) deliberately does NOT also call respondForUseCaseError's own
    // console.error — a 503 here must not be double-logged at two
    // severities for the same event.
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
