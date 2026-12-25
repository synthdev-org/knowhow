// docs/plans/plan-management-plane.md WP5's unit test list, driven through
// the real `createAccountsServer` dispatch (fake use cases, no TCP socket) —
// mirrors member-handlers.test.ts's/auth-handlers.test.ts's own harness and
// rationale: the routing/session/rate-limit wiring under test lives partly
// in accounts-http-server.ts's dispatch and partly in
// api-key-handlers.ts's route functions, so exercising them together
// through one real server is what actually proves the wiring.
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

/** Every session-auth route below needs a resolved session — mirrors
 * member-handlers.test.ts's own `fakeResolvedSession`. */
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

const RAW_TOKEN = "kh_live_super-secret-shown-once-token";

// --- GET /api/accounts/api-keys ------------------------------------------------

describe("GET /api/accounts/api-keys", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/api-keys" });

    expect(res.status).toBe(401);
  });

  it("maps ApiKeySummary to ApiKeyDto with no tenantId and no hash field", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const listAccountApiKeys = {
      execute: vi.fn().mockResolvedValue([
        {
          id: "key-1",
          tenantId: "tenant-7",
          accessLevel: "internal",
          subject: "ci-bot",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastUsedAt: null,
        },
      ]),
    };
    const deps = fakeDeps({ resolveSession, listAccountApiKeys });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/api-keys", headers: SESSION_COOKIE_HEADER });

    expect(listAccountApiKeys.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { apiKeys: Record<string, unknown>[] };
    expect(parsed).toEqual({
      apiKeys: [{ id: "key-1", accessLevel: "internal", subject: "ci-bot", status: "active", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null }],
    });
    for (const apiKey of parsed.apiKeys) {
      expect(apiKey).not.toHaveProperty("tenantId");
      expect(apiKey).not.toHaveProperty("keyHash");
      expect(apiKey).not.toHaveProperty("hash");
      expect(apiKey).not.toHaveProperty("token");
    }
  });

  it("returns defaultScopes on the list DTO when a key has them", async () => {
    const listAccountApiKeys = {
      execute: vi.fn().mockResolvedValue([
        { id: "key-2", tenantId: "tenant-7", accessLevel: "internal", subject: "bot", status: "active", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null, defaultScopes: ["project:a"] },
      ]),
    };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-7", role: "admin" }), listAccountApiKeys }));

    const res = await dispatch(server, { url: "/api/accounts/api-keys", headers: SESSION_COOKIE_HEADER });

    expect((JSON.parse(res.body) as { apiKeys: Array<{ defaultScopes?: string[] }> }).apiKeys[0]?.defaultScopes).toEqual(["project:a"]);
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const listAccountApiKeys = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "ApiKey")) };
    const deps = fakeDeps({ resolveSession, listAccountApiKeys });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/api-keys", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/api-keys", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });
});

// --- POST /api/accounts/api-keys -----------------------------------------------

describe("POST /api/accounts/api-keys", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present (rate limit/body never consulted)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/api-keys", method: "POST", body: { accessLevel: "internal", subject: "ci-bot" } });

    expect(res.status).toBe(401);
  });

  it("calls IssueAccountApiKey with actingRole/tenantId from the session and accessLevel/subject from the body", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountApiKey = {
      execute: vi.fn().mockResolvedValue({ id: "key-1", token: RAW_TOKEN, tenantId: "tenant-7", accessLevel: "internal", subject: "ci-bot" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/api-keys",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { accessLevel: "internal", subject: "ci-bot" },
    });

    expect(issueAccountApiKey.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7", accessLevel: "internal", subject: "ci-bot" });
    expect(res.status).toBe(201);
  });

  it("passes validated defaultScopes through to the use case, and answers 400 for an invalid set without calling it", async () => {
    const issueAccountApiKey = {
      execute: vi.fn().mockResolvedValue({ id: "key-1", token: RAW_TOKEN, tenantId: "tenant-7", accessLevel: "internal", subject: "ci-bot" }),
    };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-7", role: "admin" }), issueAccountApiKey }));
    const request = (defaultScopes: unknown) =>
      dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: "ci-bot", defaultScopes } });

    expect((await request([" project:a "])).status).toBe(201);
    expect(issueAccountApiKey.execute).toHaveBeenCalledWith(expect.objectContaining({ defaultScopes: ["project:a"] }));
    expect((await request([])).status).toBe(400);
    expect((await request(["x".repeat(101)])).status).toBe(400);
    expect(issueAccountApiKey.execute).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed defaultScopes (not an array, non-string entry) with 400 and never calls the use case", async () => {
    const issueAccountApiKey = { execute: vi.fn() };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-7", role: "admin" }), issueAccountApiKey }));
    for (const defaultScopes of ["project:a", { 0: "project:a" }, [null], [["project:a"]], 7]) {
      const res = await dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: "ci-bot", defaultScopes } });
      expect(res.status).toBe(400);
    }
    expect(issueAccountApiKey.execute).not.toHaveBeenCalled();
  });

  it("an issue without defaultScopes sends no defaultScopes key to the use case and the response never echoes one (additive)", async () => {
    const issueAccountApiKey = { execute: vi.fn().mockResolvedValue({ id: "key-1", token: RAW_TOKEN, tenantId: "tenant-7", accessLevel: "internal", subject: "ci-bot" }) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-7", role: "admin" }), issueAccountApiKey }));
    const res = await dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: "ci-bot" } });
    expect(Object.keys(issueAccountApiKey.execute.mock.calls[0]![0] as object)).not.toContain("defaultScopes");
    expect(res.body).not.toContain("defaultScopes");
  });

  it("returns the raw token exactly once in the response body, and no console log line contains it", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountApiKey = {
      execute: vi.fn().mockResolvedValue({ id: "key-1", token: RAW_TOKEN, tenantId: "tenant-7", accessLevel: "internal", subject: "ci-bot" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/api-keys",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { accessLevel: "internal", subject: "ci-bot" },
    });

    expect(res.status).toBe(201);
    const responseBody = JSON.parse(res.body) as { id: string; token: string; accessLevel: string; subject: string };
    expect(responseBody).toEqual({ id: "key-1", token: RAW_TOKEN, accessLevel: "internal", subject: "ci-bot" });

    // Exactly one occurrence of the raw token across the whole response —
    // never repeated elsewhere in the body, and never present in ANY logged
    // call argument (D13: "no [...] shown-once API key is EVER logged").
    expect(res.body.split(RAW_TOKEN).length - 1).toBe(1);

    const allLoggedArgs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls];
    for (const args of allLoggedArgs) {
      for (const arg of args) {
        expect(JSON.stringify(arg)).not.toContain(RAW_TOKEN);
      }
    }
  });

  it("logs exactly the documented {keyId, subject} shape on successful issuance — no extra fields", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountApiKey = {
      execute: vi.fn().mockResolvedValue({ id: "key-1", token: RAW_TOKEN, tenantId: "tenant-7", accessLevel: "internal", subject: "ci-bot" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/api-keys",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { accessLevel: "internal", subject: "ci-bot" },
    });

    expect(res.status).toBe(201);
    // Exact shape — {keyId, subject} and nothing else (no tenantId, no
    // accessLevel, no token) — deep-equal via toHaveBeenCalledWith catches
    // both missing and extra fields.
    expect(infoSpy).toHaveBeenCalledWith("accounts: api key issued", { keyId: "key-1", subject: "ci-bot" });
  });

  it("maps ForbiddenError to 403 for a member-role session hitting this admin-only route — no adapter-level role check", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const issueAccountApiKey = { execute: vi.fn().mockRejectedValue(new ForbiddenError("issue", "ApiKey")) };
    const deps = fakeDeps({ resolveSession, issueAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/api-keys",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { accessLevel: "internal", subject: "ci-bot" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("refuses a member with 403 without draining the tenant's issuance bucket", async () => {
    const role = { current: "member" as "admin" | "member" };
    const resolveSession = { execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-drain", role: role.current, sessionId: "session-1" })) };
    const issueAccountApiKey = { execute: vi.fn().mockResolvedValue({ id: "key-x", token: RAW_TOKEN, tenantId: "tenant-drain", accessLevel: "internal", subject: "ci-bot" }) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession, issueAccountApiKey, now: () => 0 }));
    const post = () => dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: "ci-bot" } });

    for (let i = 0; i < 30; i++) {
      expect((await post()).status).toBe(403);
    }
    expect(issueAccountApiKey.execute).not.toHaveBeenCalled();

    role.current = "admin";
    for (let i = 0; i < 20; i++) {
      expect((await post()).status).toBe(201);
    }
    expect((await post()).status).toBe(429);
  });

  it("returns 429 once the per-tenant issuance bucket (APIKEY_ISSUE_TENANT_LIMIT, capacity 20) is exhausted", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-issue", role: "admin" });
    const issueAccountApiKey = {
      execute: vi.fn().mockResolvedValue({ id: "key-x", token: RAW_TOKEN, tenantId: "tenant-issue", accessLevel: "internal", subject: "ci-bot" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountApiKey, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/api-keys",
        method: "POST",
        headers: SESSION_COOKIE_HEADER,
        body: { accessLevel: "internal", subject: `bot-${i}` },
      });
      expect(res.status).toBe(201);
    }

    const exhausted = await dispatch(server, {
      url: "/api/accounts/api-keys",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { accessLevel: "internal", subject: "one-too-many" },
    });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(issueAccountApiKey.execute).toHaveBeenCalledTimes(20);
  });

  it("buckets the issuance limit independently per tenant", async () => {
    let now = 0;
    const issueAccountApiKey = {
      execute: vi.fn().mockResolvedValue({ id: "key-x", token: RAW_TOKEN, tenantId: "tenant-a", accessLevel: "internal", subject: "bot" }),
    };
    const deps = fakeDeps({ issueAccountApiKey, now: () => now, resolveSession: fakeResolvedSession({ tenantId: "tenant-a", role: "admin" }) });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: `a${i}` } });
      expect(res.status).toBe(201);
    }
    const tenantAExhausted = await dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: "overflow" } });
    expect(tenantAExhausted.status).toBe(429);

    // A different resolved session (different tenant), same server/same
    // rate-limiter instance, still has a fresh bucket — mirrors
    // member-handlers.test.ts's own per-tenant isolation assertion for
    // INVITE_TENANT_LIMIT.
    deps.resolveSession = fakeResolvedSession({ tenantId: "tenant-b", role: "admin" });
    const tenantBRes = await dispatch(server, { url: "/api/accounts/api-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { accessLevel: "internal", subject: "b0" } });
    expect(tenantBRes.status).toBe(201);
  });
});

// --- DELETE /api/accounts/api-keys/{keyId} --------------------------------------

describe("DELETE /api/accounts/api-keys/{keyId}", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/api-keys/key-42", method: "DELETE" });

    expect(res.status).toBe(401);
  });

  it("calls RevokeAccountApiKey with actingRole/tenantId from the session and keyId from the path, returning 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountApiKey = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/api-keys/key-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(revokeAccountApiKey.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", keyId: "key-42" });
    expect(res.status).toBe(204);
  });

  it("is idempotent: revoking an unknown/already-revoked keyId still resolves void and returns 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    // RevokeAccountApiKey's own contract (ground truth table): "Revoke is
    // idempotent, throws nothing typed" — a never-issued or already-revoked
    // id still resolves `void`, never rejects.
    const revokeAccountApiKey = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountApiKey });
    const { server } = createAccountsServer(deps);

    const first = await dispatch(server, { url: "/api/accounts/api-keys/never-issued", method: "DELETE", headers: SESSION_COOKIE_HEADER });
    const second = await dispatch(server, { url: "/api/accounts/api-keys/never-issued", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(revokeAccountApiKey.execute).toHaveBeenCalledTimes(2);
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const revokeAccountApiKey = { execute: vi.fn().mockRejectedValue(new ForbiddenError("revoke", "ApiKey")) };
    const deps = fakeDeps({ resolveSession, revokeAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/api-keys/key-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("logs exactly the documented {keyId} shape on successful revoke — no extra fields", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountApiKey = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountApiKey });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/api-keys/key-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(204);
    // Exact shape — {keyId} and nothing else (no tenantId, no
    // accessLevel/subject leaking in) — deep-equal via toHaveBeenCalledWith
    // catches both missing and extra fields.
    expect(infoSpy).toHaveBeenCalledWith("accounts: api key revoked", { keyId: "key-42" });
  });
});
