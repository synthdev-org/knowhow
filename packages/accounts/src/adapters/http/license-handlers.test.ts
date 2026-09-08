// spec-licensing.md Decision 5's unit test coverage for
// `GET /api/accounts/license`, driven through the real `createAccountsServer`
// dispatch (fake use cases, no TCP socket) — mirrors api-key-handlers.test.ts's
// own harness and rationale: the routing/session wiring under test lives
// partly in accounts-http-server.ts's dispatch and partly in
// license-handlers.ts's own route function, so exercising them together
// through one real server is what actually proves the wiring.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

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
    getLicenseStatus: unexercisedUseCase("getLicenseStatus"),
    licenseStatusProvider: { getStatus: async () => ({ state: "valid" as const }) },
    listConflicts: unexercisedUseCase("listConflicts"),
    dismissConflict: unexercisedUseCase("dismissConflict"),
    revertResolution: unexercisedUseCase("revertResolution"),
    getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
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
  remoteAddress?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const stream = Readable.from([]);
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

function fakeResolvedSession(overrides: { userId?: string; tenantId?: string; role?: "admin" | "member" } = {}) {
  return {
    execute: vi.fn().mockResolvedValue({
      ok: true,
      userId: overrides.userId ?? "user-1",
      tenantId: overrides.tenantId ?? "tenant-1",
      role: overrides.role ?? "admin",
      sessionId: "session-1",
    }),
  };
}

const SESSION_COOKIE_HEADER = { cookie: `${SESSION_COOKIE_NAME}=tok` };

describe("GET /api/accounts/license", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/license" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls GetLicenseStatus with the session's actingRole/tenantId and maps a valid status", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const getLicenseStatus = { execute: vi.fn().mockResolvedValue({ state: "valid" }) };
    const deps = fakeDeps({ resolveSession, getLicenseStatus });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/license", headers: SESSION_COOKIE_HEADER });

    expect(getLicenseStatus.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ state: "valid" });
  });

  it("maps a warning status to the pinned DTO shape (reason/notValidSince/disablesAt as ISO strings)", async () => {
    const resolveSession = fakeResolvedSession();
    const getLicenseStatus = {
      execute: vi.fn().mockResolvedValue({
        state: "warning",
        reason: "trial_expired",
        notValidSince: new Date("2026-07-01T00:00:00.000Z"),
        disablesAt: new Date("2026-07-31T00:00:00.000Z"),
      }),
    };
    const deps = fakeDeps({ resolveSession, getLicenseStatus });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/license", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      state: "warning",
      reason: "trial_expired",
      notValidSince: "2026-07-01T00:00:00.000Z",
      disablesAt: "2026-07-31T00:00:00.000Z",
    });
  });

  it("maps a disabled status to the pinned DTO shape — no disablesAt field (it already happened)", async () => {
    const resolveSession = fakeResolvedSession();
    const getLicenseStatus = {
      execute: vi.fn().mockResolvedValue({
        state: "disabled",
        reason: "revoked",
        notValidSince: new Date("2026-06-01T00:00:00.000Z"),
      }),
    };
    const deps = fakeDeps({ resolveSession, getLicenseStatus });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/license", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual({ state: "disabled", reason: "revoked", notValidSince: "2026-06-01T00:00:00.000Z" });
    expect(body).not.toHaveProperty("disablesAt");
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const getLicenseStatus = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "TenantSettings")) };
    const deps = fakeDeps({ resolveSession, getLicenseStatus });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/license", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/license", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });

  it("returns 503 when the underlying LicenseStatusProvider is unavailable", async () => {
    const resolveSession = fakeResolvedSession();
    const getLicenseStatus = { execute: vi.fn().mockRejectedValue(new Error("provider unavailable")) };
    const deps = fakeDeps({ resolveSession, getLicenseStatus });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/license", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });
});
