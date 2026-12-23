// docs/specs/spec-connector-health.md Decision 3's unit test coverage for
// `POST /api/accounts/connectors/{instance}/{container}/retry` and
// `POST .../clear-quarantine` (plan-deliver-connector-health.md WP5), driven
// through the real `createAccountsServer` dispatch (fake use cases, no TCP
// socket) — mirrors connector-health-handlers.test.ts's own harness, and the
// exhaust-then-429-then-rejection-observability rate-limit pattern from
// webhook-handlers.test.ts:816-876. WP6 (this revision) extends this SAME
// file with `POST /api/accounts/webhook-containers/{id}/redeliver` (the
// plan's own instruction: "EXTEND, do not duplicate") plus a case proving
// `CONNECTOR_ACTION_TENANT_LIMIT` is genuinely SHARED across both routes,
// not two independent buckets.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Meter } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConnectorContainerNotFoundError } from "@knowhow/connectors-runtime";
import { WebhookContainerNotFoundError } from "@knowhow/connectors-webhook";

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

function fakeMeter(): Meter & { counters: Map<string, { add: ReturnType<typeof vi.fn> }> } {
  const counters = new Map<string, { add: ReturnType<typeof vi.fn> }>();
  return {
    createCounter: (name: string) => {
      const counter = { add: vi.fn() };
      counters.set(name, counter);
      return counter;
    },
    counters,
  } as unknown as Meter & { counters: Map<string, { add: ReturnType<typeof vi.fn> }> };
}

const SESSION_COOKIE_HEADER = { cookie: `${SESSION_COOKIE_NAME}=tok` };
const RETRY_URL = "/api/accounts/connectors/acme-confluence/ARCH/retry";
const CLEAR_QUARANTINE_URL = "/api/accounts/connectors/acme-confluence/ARCH/clear-quarantine";
const REDELIVER_URL = "/api/accounts/webhook-containers/container-1/redeliver";

describe("POST /api/accounts/connectors/{instance}/{container}/retry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: RETRY_URL, method: "POST" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls RetryAccountConnectorSync with the session's actingRole/tenantId and the path params, then returns the {status: 'requested'} ack", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(retryAccountConnectorSync.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "requested" });
  });

  it("logs the structured success line on an accepted request", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", userId: "user-7", role: "admin" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action succeeded", {
      tenantId: "tenant-7",
      actorUserId: "user-7",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      action: "retry",
    });
  });

  it("maps a member's request to 403 BEFORE ever calling the use case — the route authorizes ahead of the rate limiter (see the rate-limit-budget test below) using the SAME canonical assertCan/defineAbilityFor check the use case itself runs, not a hand-rolled duplicate", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const retryAccountConnectorSync = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "ConnectorHealth")) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
    expect(retryAccountConnectorSync.execute).not.toHaveBeenCalled();
  });

  // Regression coverage for the fix (code review finding — connectors/health
  // WP7): a prior revision consumed a CONNECTOR_ACTION_TENANT_LIMIT token
  // BEFORE the use case's own assertCan check ever ran, letting a non-admin
  // member burn the tenant's shared remediation budget with requests that
  // were always going to be rejected. Authorizing first means a member's
  // repeated requests never consume the bucket at all.
  it("a member's repeated requests never consume the shared rate-limit bucket — the admin's own budget stays intact", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-member-spam", role: "member" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 25; i++) {
      const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(403);
    }
    expect(retryAccountConnectorSync.execute).not.toHaveBeenCalled();

    // The bucket is still full — an admin's very next request succeeds
    // immediately, not a 429.
    resolveSession.execute.mockResolvedValue({
      ok: true,
      userId: "user-1",
      tenantId: "tenant-member-spam",
      role: "admin",
      sessionId: "session-1",
    });
    const adminRes = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
    expect(adminRes.status).toBe(200);
  });

  it("maps ConnectorContainerNotFoundError to 404 — a cross-tenant/guessed container key never surfaces another tenant's row", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-a" });
    const retryAccountConnectorSync = {
      execute: vi.fn().mockRejectedValue(new ConnectorContainerNotFoundError("acme-confluence", "ARCH")),
    };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("logs the structured failure line — distinct from the success shape — when the use case rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    const failure = new Error("connector registry unavailable");
    const retryAccountConnectorSync = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith("accounts: connector action failed", {
      tenantId: "tenant-9",
      actorUserId: "user-9",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      action: "retry",
      error: failure,
    });
  });

  it("returns 429 once the per-tenant CONNECTOR_ACTION_TENANT_LIMIT bucket (capacity 20) is exhausted", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-retry" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(200);
    }

    const exhausted = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(retryAccountConnectorSync.execute).toHaveBeenCalledTimes(20);
  });

  it("increments the rate-limit-rejections counter and warns with the tenant-scoped key on a 429", async () => {
    let now = 0;
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-retry" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync, now: () => now, meter });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
    }
    const exhausted = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(exhausted.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "connectors/retry" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "connectors/retry", key: "tenant:tenant-retry" });
  });
});

describe("POST /api/accounts/connectors/{instance}/{container}/clear-quarantine", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls ClearAccountConnectorQuarantine with the session's actingRole/tenantId and the path params, then returns 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockResolvedValue({ cleared: true }) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(clearAccountConnectorQuarantine.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });
    expect(res.status).toBe(204);
  });

  it("logs the structured success line on success", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", userId: "user-7", role: "admin" });
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockResolvedValue({ cleared: true }) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action succeeded", {
      tenantId: "tenant-7",
      actorUserId: "user-7",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      action: "clear-quarantine",
    });
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "ConnectorHealth")) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  // Regression coverage for the fix (code review finding — connectors/health
  // WP7): this route was the only one of the three connector-remediation
  // handlers with no early `isAuthorizedForConnectorAction` pre-check — safe
  // only because it carries no rate limiter to protect. Now structurally
  // identical to handleRetryConnectorSync/handleRedeliverParkedEvents above,
  // so a future rate limiter added to this route inherits the correct
  // ordering automatically.
  it("maps a member's request to 403 BEFORE ever calling the use case — same early check as retry/redeliver above", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "ConnectorHealth")) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
    expect(clearAccountConnectorQuarantine.execute).not.toHaveBeenCalled();
  });

  it("logs the structured failure line when the use case rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    const failure = new Error("sync-state store unavailable");
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith("accounts: connector action failed", {
      tenantId: "tenant-9",
      actorUserId: "user-9",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
      action: "clear-quarantine",
      error: failure,
    });
  });

  it("is NEVER rate-limited — 21 consecutive requests all reach the use case (Decision 3's deliberate exclusion)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-clear" });
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockResolvedValue({ cleared: true }) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 21; i++) {
      const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(204);
    }
    expect(clearAccountConnectorQuarantine.execute).toHaveBeenCalledTimes(21);
  });

  it("returns 204 (not 404) for a nonexistent/cross-tenant container — ClearConnectorQuarantine's own {cleared: false} no-op, not an error, is by design (see that use case's own doc comment: SyncStateStore.get is already tenant-scoped, so a cross-tenant guess is indistinguishable from 'doesn't exist')", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-a" });
    const clearAccountConnectorQuarantine = { execute: vi.fn().mockResolvedValue({ cleared: false }) };
    const deps = fakeDeps({ resolveSession, clearAccountConnectorQuarantine });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: CLEAR_QUARANTINE_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(204);
    expect(res.body).toBe("");
    expect(clearAccountConnectorQuarantine.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-a",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });
  });
});

describe("POST /api/accounts/webhook-containers/{id}/redeliver", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: REDELIVER_URL, method: "POST" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("calls RedeliverAccountParkedEvents with the session's actingRole/tenantId and the path param, then returns the {status: 'requested'} ack", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(redeliverAccountParkedEvents.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      id: "container-1",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "requested" });
  });

  it("logs the structured success line on an accepted request", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", userId: "user-7", role: "admin" });
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(infoSpy).toHaveBeenCalledWith("accounts: connector action succeeded", {
      tenantId: "tenant-7",
      actorUserId: "user-7",
      containerKey: "container-1",
      action: "redeliver",
    });
  });

  it("maps a member's request to 403 BEFORE ever calling the use case — the route authorizes ahead of the rate limiter using the SAME canonical assertCan/defineAbilityFor check the use case itself runs, not a hand-rolled duplicate", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const redeliverAccountParkedEvents = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "ConnectorHealth")) };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
    expect(redeliverAccountParkedEvents.execute).not.toHaveBeenCalled();
  });

  it("maps WebhookContainerNotFoundError to 404 — a cross-tenant/guessed container id never surfaces another tenant's row", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-a" });
    const redeliverAccountParkedEvents = {
      execute: vi.fn().mockRejectedValue(new WebhookContainerNotFoundError("container-1")),
    };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("logs the structured failure line — distinct from the success shape — when the use case rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    const failure = new Error("push-inbox store unavailable");
    const redeliverAccountParkedEvents = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith("accounts: connector action failed", {
      tenantId: "tenant-9",
      actorUserId: "user-9",
      containerKey: "container-1",
      action: "redeliver",
      error: failure,
    });
  });

  it("returns 429 once the per-tenant CONNECTOR_ACTION_TENANT_LIMIT bucket (capacity 20) is exhausted", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-redeliver" });
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(200);
    }

    const exhausted = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(redeliverAccountParkedEvents.execute).toHaveBeenCalledTimes(20);
  });

  // Regression coverage for the fix (code review finding — connectors/health
  // WP7): see the matching /retry test above for the full rationale.
  it("a member's repeated requests never consume the shared rate-limit bucket — the admin's own budget stays intact", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-member-spam-redeliver", role: "member" });
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, redeliverAccountParkedEvents, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 25; i++) {
      const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(403);
    }
    expect(redeliverAccountParkedEvents.execute).not.toHaveBeenCalled();

    resolveSession.execute.mockResolvedValue({
      ok: true,
      userId: "user-1",
      tenantId: "tenant-member-spam-redeliver",
      role: "admin",
      sessionId: "session-1",
    });
    const adminRes = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
    expect(adminRes.status).toBe(200);
  });
});

describe("CONNECTOR_ACTION_TENANT_LIMIT is genuinely shared across /retry and /redeliver (Decision 3: one bucket, not two)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exhausting the bucket via /retry causes the next /redeliver request for the SAME tenant to 429", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-shared" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync, redeliverAccountParkedEvents, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(200);
    }

    // The bucket is now empty for tenant-shared — a DIFFERENT route
    // (/redeliver), same tenant, is rejected too, proving one shared bucket
    // rather than each route getting its own independent capacity.
    const exhausted = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(redeliverAccountParkedEvents.execute).not.toHaveBeenCalled();
  });

  it("exhausting the bucket via /redeliver causes the next /retry request for the SAME tenant to 429", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-shared-2" });
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync, redeliverAccountParkedEvents, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(200);
    }

    const exhausted = await dispatch(server, { url: RETRY_URL, method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(retryAccountConnectorSync.execute).not.toHaveBeenCalled();
  });

  it("two DIFFERENT tenants each get their own full 20-token bucket on the SAME server/limiter, shared across routes only within a tenant", async () => {
    let now = 0;
    // ONE server, ONE TokenBucketRateLimiter instance — tenant is varied per
    // request via the session cookie's own token, not by standing up a
    // second server, so this genuinely proves per-tenant bucket keying
    // (`tenant:<id>`) on the real shared limiter, not two independent
    // limiter instances that would trivially never interfere with each
    // other regardless of keying.
    const resolveSession = {
      execute: vi.fn(async ({ token }: { token: string }) => ({
        ok: true as const,
        userId: "user-1",
        tenantId: token === "tok-tenant-a" ? "tenant-shared-a" : "tenant-shared-b",
        role: "admin" as const,
        sessionId: "session-1",
      })),
    };
    const retryAccountConnectorSync = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const redeliverAccountParkedEvents = { execute: vi.fn().mockResolvedValue({ status: "requested" }) };
    const deps = fakeDeps({ resolveSession, retryAccountConnectorSync, redeliverAccountParkedEvents, now: () => now });
    const { server } = createAccountsServer(deps);

    const cookieForA = { cookie: `${SESSION_COOKIE_NAME}=tok-tenant-a` };
    const cookieForB = { cookie: `${SESSION_COOKIE_NAME}=tok-tenant-b` };

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, { url: RETRY_URL, method: "POST", headers: cookieForA });
      expect(res.status).toBe(200);
    }
    const exhaustedA = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: cookieForA });
    expect(exhaustedA.status).toBe(429);

    // Tenant B's own bucket is untouched by tenant A's exhaustion — its
    // /redeliver call still succeeds, proving the shared-bucket scoping is
    // per-tenant, not global.
    const stillOkForB = await dispatch(server, { url: REDELIVER_URL, method: "POST", headers: cookieForB });
    expect(stillOkForB.status).toBe(200);
  });
});
