// docs/specs/spec-connector-health.md Decision 1/2's unit test coverage for
// `GET /api/accounts/connectors/health` and (plan-deliver-connector-
// health.md WP3) `GET /api/accounts/connectors/webhook-health`, driven
// through the real `createAccountsServer` dispatch (fake use cases, no TCP
// socket) — mirrors license-handlers.test.ts's own harness and rationale.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectorHealthSummary } from "@knowhow/connectors-runtime";
import type { WebhookContainerHealthSummary } from "@knowhow/connectors-webhook";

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

const SUMMARY: ConnectorHealthSummary = {
  connectorInstance: "acme-confluence",
  containerKey: "ARCH",
  status: "healthy",
  cursor: "cursor-1",
  lastIncrementalAt: "2026-08-01T00:00:00.000Z",
  lastSweepAt: null,
  lastError: null,
  consecutiveFailures: 0,
  quarantined: false,
  nextAttemptAt: null,
  lastRunDocumentsDelivered: 0,
  lastRunDocumentsFailed: 0,
  lastRunOutcome: null,
  errorClass: null,
  updatedAt: "2026-08-01T00:00:00.000Z",
};

describe("GET /api/accounts/connectors/health", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/connectors/health" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls GetConnectorHealth with the session's actingRole/tenantId and maps the result", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const getConnectorHealth = { execute: vi.fn().mockResolvedValue([SUMMARY]) };
    const deps = fakeDeps({ resolveSession, getConnectorHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(getConnectorHealth.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ connectorHealth: [SUMMARY] });
  });

  it.each([
    ["member", "Entity failed to be updated: 3"],
    ["admin", "acme-confluence:12345: Entity failed to be updated: 3"],
  ] as const)("shows %s the lastError %s (source id is admin-only)", async (role, expected) => {
    const failing = { ...SUMMARY, lastError: "acme-confluence:12345: Entity failed to be updated: 3" };
    const getConnectorHealth = { execute: vi.fn().mockResolvedValue([failing]) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ role }), getConnectorHealth }));

    const res = await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(JSON.parse(res.body).connectorHealth[0].lastError).toBe(expected);
  });

  it("returns an empty list, not an error, when the tenant has no configured containers", async () => {
    const resolveSession = fakeResolvedSession();
    const getConnectorHealth = { execute: vi.fn().mockResolvedValue([]) };
    const deps = fakeDeps({ resolveSession, getConnectorHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ connectorHealth: [] });
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const getConnectorHealth = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "ConnectorHealth")) };
    const deps = fakeDeps({ resolveSession, getConnectorHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });

  it("logs a structured console.error on a failed read, distinct from the mutating actions' success log shape (Decision 7/Observability NFR)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    const failure = new Error("provider unavailable");
    const getConnectorHealth = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession, getConnectorHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: connector health read failed", {
      tenantId: "tenant-9",
      actorUserId: "user-9",
      error: failure,
    });
  });

  it("logs a structured console.error even when session resolution itself fails unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/connectors/health", headers: SESSION_COOKIE_HEADER });

    expect(errorSpy).toHaveBeenCalledWith("accounts: connector health read failed", { error: failure });
  });
});

const WEBHOOK_SUMMARY: WebhookContainerHealthSummary = {
  containerId: "container-1",
  name: "Zapier feed",
  lastReceivedAt: "2026-08-05T00:00:00.000Z",
  lastDeliveredAt: "2026-08-05T00:00:05.000Z",
  lastError: null,
  lastErrorAt: null,
  parkedCount: 0,
};

describe("GET /api/accounts/connectors/webhook-health", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls GetWebhookHealth with the session's actingRole/tenantId and maps the result", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const getWebhookHealth = { execute: vi.fn().mockResolvedValue([WEBHOOK_SUMMARY]) };
    const deps = fakeDeps({ resolveSession, getWebhookHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(getWebhookHealth.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ webhookHealth: [WEBHOOK_SUMMARY] });
  });

  it("returns an empty list, not an error, when the tenant has no configured webhook containers", async () => {
    const resolveSession = fakeResolvedSession();
    const getWebhookHealth = { execute: vi.fn().mockResolvedValue([]) };
    const deps = fakeDeps({ resolveSession, getWebhookHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ webhookHealth: [] });
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const getWebhookHealth = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "ConnectorHealth")) };
    const deps = fakeDeps({ resolveSession, getWebhookHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
  });

  it("logs a structured console.error on a failed read, distinct from the mutating actions' success log shape (Decision 7/Observability NFR)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    const failure = new Error("provider unavailable");
    const getWebhookHealth = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession, getWebhookHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: connector health read failed", {
      tenantId: "tenant-9",
      actorUserId: "user-9",
      error: failure,
    });
  });

  it("logs a structured console.error even when session resolution itself fails unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(errorSpy).toHaveBeenCalledWith("accounts: connector health read failed", { error: failure });
  });

  it("a cross-tenant lookup never surfaces another tenant's containers — the port itself is tenant-scoped, this route never substitutes a caller-supplied tenantId", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-a" });
    const byTenant: Record<string, WebhookContainerHealthSummary[]> = { "tenant-a": [WEBHOOK_SUMMARY], "tenant-b": [] };
    const getWebhookHealth = { execute: vi.fn(async (input: { tenantId: string }) => byTenant[input.tenantId] ?? []) };
    const deps = fakeDeps({ resolveSession, getWebhookHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/connectors/webhook-health", headers: SESSION_COOKIE_HEADER });

    expect(getWebhookHealth.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-a" });
    expect(JSON.parse(res.body)).toEqual({ webhookHealth: [WEBHOOK_SUMMARY] });
  });
});

describe("GET /api/accounts/connectors/failing-documents", () => {
  const URL_BASE = "/api/accounts/connectors/failing-documents";
  const RESULT = {
    total: 12,
    documents: [{ sourceId: "inst:doc-1", title: "Doc 1", lastAttemptedAt: "2026-08-01T00:00:00.000Z", lastError: "boom", errorClass: "persistent" as const }],
  };

  it("returns 401 without a session", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const res = await dispatch(server, { url: `${URL_BASE}?connectorInstance=i&containerKey=c` });
    expect(res.status).toBe(401);
  });

  it("passes the session role/tenant and query to the use case (default limit 10) and returns the DTO", async () => {
    const getConnectorFailingDocuments = { execute: vi.fn().mockResolvedValue(RESULT) };
    const deps = fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-7", role: "admin" }), getConnectorFailingDocuments });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `${URL_BASE}?connectorInstance=inst&containerKey=repo`, headers: SESSION_COOKIE_HEADER });

    expect(getConnectorFailingDocuments.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7", connectorInstance: "inst", containerKey: "repo", limit: 10 });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(RESULT);
  });

  it("clamps an oversized limit to the maximum", async () => {
    const getConnectorFailingDocuments = { execute: vi.fn().mockResolvedValue(RESULT) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), getConnectorFailingDocuments }));

    await dispatch(server, { url: `${URL_BASE}?connectorInstance=i&containerKey=c&limit=9999`, headers: SESSION_COOKIE_HEADER });

    expect(getConnectorFailingDocuments.execute).toHaveBeenCalledWith(expect.objectContaining({ limit: 50 }));
  });

  it.each([
    ["missing connectorInstance", "?containerKey=c", "connectorInstance"],
    ["missing containerKey", "?connectorInstance=i", "containerKey"],
    ["a non-numeric limit", "?connectorInstance=i&containerKey=c&limit=abc", "limit"],
  ])("answers 400 for %s", async (_label, query, field) => {
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession() }));
    const res = await dispatch(server, { url: `${URL_BASE}${query}`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field });
  });

  it("maps ForbiddenError (a member) to 403", async () => {
    const getConnectorFailingDocuments = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "ConnectorDiagnostics")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ role: "member" }), getConnectorFailingDocuments }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await dispatch(server, { url: `${URL_BASE}?connectorInstance=i&containerKey=c`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("maps an unexpected failure to 503", async () => {
    const getConnectorFailingDocuments = { execute: vi.fn().mockRejectedValue(new Error("db down")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), getConnectorFailingDocuments }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await dispatch(server, { url: `${URL_BASE}?connectorInstance=i&containerKey=c`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
  });
});
