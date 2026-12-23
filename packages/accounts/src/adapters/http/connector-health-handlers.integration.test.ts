// docs/specs/spec-connector-health.md Decision 1/2's transport integration
// tests for `GET /api/accounts/connectors/health` and (plan-deliver-
// connector-health.md WP3) `GET /api/accounts/connectors/webhook-health` —
// mirrors accounts-http-server.integration.test.ts's own shape exactly (real
// `node:http` socket via `server.listen(0, "127.0.0.1")`, real `fetch()`
// round trips, `afterEach(close)`). Every use case in `AccountsServerDeps`
// stays FAKED throughout (rule-testing rule 7 — the real-Postgres proof
// lives in connectors/runtime's/connectors/webhook's own *.integration.test.ts
// files, which this file does not duplicate); what THIS file proves is each
// route's real transport wiring — a genuine 401/200/403 observed over the
// wire, not a direct-dispatch call.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectorHealthSummary } from "@knowhow/connectors-runtime";
import type { WebhookContainerHealthSummary } from "@knowhow/connectors-webhook";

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

describe("GET /api/accounts/connectors/health — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/connectors/health", server.baseURL));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 200 with the mapped connector health list over a real socket, for a valid session", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" })),
    };
    const getConnectorHealth = { execute: vi.fn(async () => [SUMMARY]) };
    const server = await startServer(buildDeps({ resolveSession, getConnectorHealth }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/connectors/health", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connectorHealth: [SUMMARY] });
    expect(getConnectorHealth.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-1" });
  });

  it("returns 403 over a real socket when the use case rejects with ForbiddenError", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" })),
    };
    const getConnectorHealth = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("read", "ConnectorHealth"))) };
    const server = await startServer(buildDeps({ resolveSession, getConnectorHealth }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/connectors/health", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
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

describe("GET /api/accounts/connectors/webhook-health — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/connectors/webhook-health", server.baseURL));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 200 with the mapped webhook health list over a real socket, for a valid session", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" })),
    };
    const getWebhookHealth = { execute: vi.fn(async () => [WEBHOOK_SUMMARY]) };
    const server = await startServer(buildDeps({ resolveSession, getWebhookHealth }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/connectors/webhook-health", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ webhookHealth: [WEBHOOK_SUMMARY] });
    expect(getWebhookHealth.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-1" });
  });

  it("returns 403 over a real socket when the use case rejects with ForbiddenError", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" })),
    };
    const getWebhookHealth = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("read", "ConnectorHealth"))) };
    const server = await startServer(buildDeps({ resolveSession, getWebhookHealth }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/connectors/webhook-health", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });
});

describe("GET /api/accounts/connectors/failing-documents — transport integration", () => {
  let close: (() => Promise<void>) | undefined;
  const QUERY = "?connectorInstance=inst&containerKey=repo&limit=5";
  const RESULT = {
    total: 1,
    documents: [{ sourceId: "inst:doc-1", title: "Doc 1", lastAttemptedAt: "2026-08-01T00:00:00.000Z", lastError: "boom", errorClass: "persistent" as const }],
  };
  const adminSession = {
    execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
  };

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/connectors/failing-documents${QUERY}`, server.baseURL));

    expect(response.status).toBe(401);
  });

  it("returns 200 with the failing documents over a real socket, passing the parsed query through", async () => {
    const getConnectorFailingDocuments = { execute: vi.fn(async () => RESULT) };
    const server = await startServer(buildDeps({ resolveSession: adminSession, getConnectorFailingDocuments }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/connectors/failing-documents${QUERY}`, server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(RESULT);
    expect(getConnectorFailingDocuments.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", connectorInstance: "inst", containerKey: "repo", limit: 5 });
  });

  it("returns 403 over a real socket for a member", async () => {
    const getConnectorFailingDocuments = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("read", "ConnectorDiagnostics"))) };
    const server = await startServer(buildDeps({ resolveSession: adminSession, getConnectorFailingDocuments }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/connectors/failing-documents${QUERY}`, server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });
});
