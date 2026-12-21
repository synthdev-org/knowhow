// docs/specs/spec-connector-health.md Decision 3's transport integration
// tests for `POST /api/accounts/connectors/{instance}/{container}/retry` and
// `.../clear-quarantine` (plan-deliver-connector-health.md WP5) — mirrors
// connector-health-handlers.integration.test.ts's own shape exactly (real
// `node:http` socket via `server.listen(0, "127.0.0.1")`, real `fetch()`
// round trips, `afterEach(close)`). Every use case in `AccountsServerDeps`
// stays FAKED throughout (rule-testing rule 7 — the real-Postgres proof for
// RetryConnectorSync/retry-policy.ts interaction lives in
// retry-connector-sync.integration.test.ts, which this file does not
// duplicate); what THIS file proves is the real HTTP server's status-code
// wiring (200/403/404, plus 429 once CONNECTOR_ACTION_TENANT_LIMIT is
// exhausted) for both routes, mirroring the existing
// WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT 429-test precedent in
// webhook-handlers.test.ts. WP6 (this revision) extends this SAME file with
// `POST /api/accounts/webhook-containers/{id}/redeliver`'s own 200/403/404/
// 429 transport proof, sharing the SAME `CONNECTOR_ACTION_TENANT_LIMIT`
// bucket the retry route already exercises.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConnectorContainerNotFoundError } from "@knowhow/connectors-runtime";
import { RedeliverParkedEvents, WebhookContainerNotFoundError } from "@knowhow/connectors-webhook";

import { RedeliverAccountParkedEvents } from "../../app/redeliver-account-parked-events.js";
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

async function startServer(deps: AccountsServerDeps) {
  const { server, close } = createAccountsServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  return { baseURL, close };
}

function sessionOf(overrides: { tenantId?: string; role?: "admin" | "member" } = {}) {
  return {
    execute: vi.fn(async () => ({
      ok: true as const,
      userId: "user-1",
      tenantId: overrides.tenantId ?? "tenant-1",
      role: overrides.role ?? "admin",
      sessionId: "session-1",
    })),
  };
}

const RETRY_URL = "/api/accounts/connectors/acme-confluence/ARCH/retry";
const CLEAR_QUARANTINE_URL = "/api/accounts/connectors/acme-confluence/ARCH/clear-quarantine";
const REDELIVER_URL = "/api/accounts/webhook-containers/container-1/redeliver";

describe("POST /api/accounts/connectors/{instance}/{container}/retry — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST" });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 200 with the {status: 'requested'} ack over a real socket, for a valid session", async () => {
    const resolveSession = sessionOf();
    const retryAccountConnectorSync = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const server = await startServer(buildDeps({ resolveSession, retryAccountConnectorSync }));
    close = server.close;

    const response = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "requested" });
    expect(retryAccountConnectorSync.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });
  });

  it("returns 403 over a real socket when the use case rejects with ForbiddenError", async () => {
    const resolveSession = sessionOf({ role: "member" });
    const retryAccountConnectorSync = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("manage", "ConnectorHealth"))) };
    const server = await startServer(buildDeps({ resolveSession, retryAccountConnectorSync }));
    close = server.close;

    const response = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("returns 404 over a real socket when the use case rejects with ConnectorContainerNotFoundError", async () => {
    const resolveSession = sessionOf();
    const retryAccountConnectorSync = {
      execute: vi.fn(async () => Promise.reject(new ConnectorContainerNotFoundError("acme-confluence", "ARCH"))),
    };
    const server = await startServer(buildDeps({ resolveSession, retryAccountConnectorSync }));
    close = server.close;

    const response = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("returns 429 over a real socket once CONNECTOR_ACTION_TENANT_LIMIT (capacity 20) is exhausted for the tenant", async () => {
    let now = 0;
    const resolveSession = sessionOf();
    const retryAccountConnectorSync = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const server = await startServer(buildDeps({ resolveSession, retryAccountConnectorSync, now: () => now }));
    close = server.close;

    for (let i = 0; i < 20; i++) {
      const response = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });
      expect(response.status).toBe(200);
    }

    const exhausted = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(exhausted.status).toBe(429);
    expect(await exhausted.json()).toEqual({ error: "rate_limited" });
  });
});

describe("POST /api/accounts/connectors/{instance}/{container}/clear-quarantine — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL(CLEAR_QUARANTINE_URL, server.baseURL), { method: "POST" });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 204 over a real socket, for a valid session", async () => {
    const resolveSession = sessionOf();
    const clearAccountConnectorQuarantine = { execute: vi.fn(async () => ({ cleared: true })) };
    const server = await startServer(buildDeps({ resolveSession, clearAccountConnectorQuarantine }));
    close = server.close;

    const response = await fetch(new URL(CLEAR_QUARANTINE_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(204);
    expect(clearAccountConnectorQuarantine.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      connectorInstance: "acme-confluence",
      containerKey: "ARCH",
    });
  });

  it("returns 403 over a real socket when the use case rejects with ForbiddenError", async () => {
    const resolveSession = sessionOf({ role: "member" });
    const clearAccountConnectorQuarantine = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("manage", "ConnectorHealth"))) };
    const server = await startServer(buildDeps({ resolveSession, clearAccountConnectorQuarantine }));
    close = server.close;

    const response = await fetch(new URL(CLEAR_QUARANTINE_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("is never rate-limited over a real socket — exceeds the retry route's own 20-request bucket size with zero 429s", async () => {
    let now = 0;
    const resolveSession = sessionOf();
    const clearAccountConnectorQuarantine = { execute: vi.fn(async () => ({ cleared: true })) };
    const server = await startServer(buildDeps({ resolveSession, clearAccountConnectorQuarantine, now: () => now }));
    close = server.close;

    for (let i = 0; i < 25; i++) {
      const response = await fetch(new URL(CLEAR_QUARANTINE_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });
      expect(response.status).toBe(204);
    }
  });
});

describe("POST /api/accounts/webhook-containers/{id}/redeliver — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL(REDELIVER_URL, server.baseURL), { method: "POST" });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 200 with the {status: 'requested'} ack over a real socket, for a valid session", async () => {
    const resolveSession = sessionOf();
    const redeliverAccountParkedEvents = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const server = await startServer(buildDeps({ resolveSession, redeliverAccountParkedEvents }));
    close = server.close;

    const response = await fetch(new URL(REDELIVER_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "requested" });
    expect(redeliverAccountParkedEvents.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      id: "container-1",
    });
  });

  it("returns 403 over a real socket when the use case rejects with ForbiddenError", async () => {
    const resolveSession = sessionOf({ role: "member" });
    const redeliverAccountParkedEvents = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("manage", "ConnectorHealth"))) };
    const server = await startServer(buildDeps({ resolveSession, redeliverAccountParkedEvents }));
    close = server.close;

    const response = await fetch(new URL(REDELIVER_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("returns 404 over a real socket when the use case rejects with WebhookContainerNotFoundError", async () => {
    const resolveSession = sessionOf();
    const redeliverAccountParkedEvents = {
      execute: vi.fn(async () => Promise.reject(new WebhookContainerNotFoundError("container-1"))),
    };
    const server = await startServer(buildDeps({ resolveSession, redeliverAccountParkedEvents }));
    close = server.close;

    const response = await fetch(new URL(REDELIVER_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("returns 404 over a real socket through the REAL RedeliverAccountParkedEvents/RedeliverParkedEvents chain when no container exists for this tenant — proves the fix, not just the error-to-status mapping (unlike the test above, this one exercises the actual existence check redeliver-parked-events.ts now performs; it would fail if that check were removed, since unparkContainer's own raw UPDATE never throws on a miss)", async () => {
    const resolveSession = sessionOf();
    // A realistic fake WebhookContainerStore/PushInboxStore/DeliverPushEvents
    // trio — findById genuinely has no row for ("tenant-1", "container-1"),
    // the same shape a real tenant-scoped Postgres lookup would report for a
    // nonexistent or cross-tenant id. unparkContainer/drainContainer are
    // wired so the test can assert they're never reached.
    const findById = vi.fn(async () => null);
    const unparkContainer = vi.fn(async () => 0);
    const drainContainer = vi.fn(async () => undefined);
    const redeliverParkedEvents = new RedeliverParkedEvents({
      webhookContainerStore: { findById },
      pushInboxStore: { unparkContainer },
      deliverPushEvents: { drainContainer },
      clock: { now: () => new Date("2026-08-08T00:00:00.000Z") },
    });
    const redeliverAccountParkedEvents = new RedeliverAccountParkedEvents({ redeliverParkedEvents });
    const server = await startServer(buildDeps({ resolveSession, redeliverAccountParkedEvents }));
    close = server.close;

    const response = await fetch(new URL(REDELIVER_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(findById).toHaveBeenCalledWith("tenant-1", "container-1");
    expect(unparkContainer).not.toHaveBeenCalled();
    expect(drainContainer).not.toHaveBeenCalled();
  });

  it("returns 429 over a real socket once CONNECTOR_ACTION_TENANT_LIMIT (capacity 20) is exhausted for the tenant — the SAME shared bucket /retry already consumes", async () => {
    let now = 0;
    const resolveSession = sessionOf();
    const retryAccountConnectorSync = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const redeliverAccountParkedEvents = { execute: vi.fn(async () => ({ status: "requested" as const })) };
    const server = await startServer(buildDeps({ resolveSession, retryAccountConnectorSync, redeliverAccountParkedEvents, now: () => now }));
    close = server.close;

    // Exhaust the bucket via /retry ...
    for (let i = 0; i < 20; i++) {
      const response = await fetch(new URL(RETRY_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });
      expect(response.status).toBe(200);
    }

    // ... and prove /redeliver (a DIFFERENT route, same tenant) is rejected
    // too, over the real socket — one shared bucket, not two.
    const exhausted = await fetch(new URL(REDELIVER_URL, server.baseURL), { method: "POST", headers: { cookie: "knowhow_session=tok" } });

    expect(exhausted.status).toBe(429);
    expect(await exhausted.json()).toEqual({ error: "rate_limited" });
    expect(redeliverAccountParkedEvents.execute).not.toHaveBeenCalled();
  });
});
