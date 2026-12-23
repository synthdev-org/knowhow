// docs/specs/spec-manage-confluence-index.md Decision 3's transport
// integration test for `GET /api/accounts/confluence-pages` — mirrors
// connector-health-handlers.integration.test.ts's own shape exactly (real
// `node:http` socket via `server.listen(0, "127.0.0.1")`, real `fetch()`
// round trips, `afterEach(close)`). Every use case in `AccountsServerDeps`
// stays FAKED throughout (rule-testing rule 7 — the real-Postgres proof
// lives in connectors/runtime's/indexing's own *.integration.test.ts files,
// which this file does not duplicate); what THIS file proves is the
// route's real transport wiring — a genuine 401/200/403 observed over the
// wire, and real query-string parsing, not a direct-dispatch call.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConfluencePageReportRow } from "../../app/get-confluence-page-report.js";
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

const ROW: ConfluencePageReportRow = {
  sourceId: "confluence-instance-1:page-1",
  containerKey: "ARCH",
  spaceKey: "ARCH",
  title: "Architecture overview",
  sourceUrl: "https://example.atlassian.net/wiki/spaces/ARCH/pages/1",
  lastAttemptedAt: "2026-08-20T00:00:00.000Z",
  lastSuccessAt: "2026-08-20T00:00:00.000Z",
  lastError: null,
};

describe("GET /api/accounts/confluence-pages — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/confluence-pages", server.baseURL));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 200 with the mapped page report over a real socket, for an admin session", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
    };
    const getConfluencePageReport = { execute: vi.fn(async () => ({ rows: [ROW] })) };
    const server = await startServer(buildDeps({ resolveSession, getConfluencePageReport }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/confluence-pages", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pages: [ROW], nextCursor: null });
    expect(getConfluencePageReport.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      cursor: undefined,
      limit: 50,
      filter: { needsAttentionOnly: undefined, search: undefined },
    });
  });

  it("returns 200 with the mapped page report over a real socket, for a member session — both roles can view the report", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" })),
    };
    const getConfluencePageReport = { execute: vi.fn(async () => ({ rows: [ROW] })) };
    const server = await startServer(buildDeps({ resolveSession, getConfluencePageReport }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/confluence-pages", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pages: [ROW], nextCursor: null });
    expect(getConfluencePageReport.execute).toHaveBeenCalledWith(expect.objectContaining({ actingRole: "member", tenantId: "tenant-1" }));
  });

  it("parses cursor/limit/needsAttentionOnly/search query params and returns the nextCursor when present", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
    };
    const getConfluencePageReport = { execute: vi.fn(async () => ({ rows: [ROW], nextCursor: "cursor-next" })) };
    const server = await startServer(buildDeps({ resolveSession, getConfluencePageReport }));
    close = server.close;

    const response = await fetch(
      new URL("/api/accounts/confluence-pages?cursor=abc&limit=10&needsAttentionOnly=true&search=runbook", server.baseURL),
      { headers: { cookie: "knowhow_session=tok" } },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pages: [ROW], nextCursor: "cursor-next" });
    expect(getConfluencePageReport.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      cursor: "abc",
      limit: 10,
      filter: { needsAttentionOnly: true, search: "runbook" },
    });
  });

  it("returns 400 invalid_argument when limit is not a positive integer", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
    };
    const getConfluencePageReport = { execute: vi.fn(async () => ({ rows: [] })) };
    const server = await startServer(buildDeps({ resolveSession, getConfluencePageReport }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/confluence-pages?limit=not-a-number", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument", field: "limit" });
    expect(getConfluencePageReport.execute).not.toHaveBeenCalled();
  });

  it("returns 403 over a real socket when the use case rejects with ForbiddenError", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" })),
    };
    const getConfluencePageReport = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("read", "ConnectorHealth"))) };
    const server = await startServer(buildDeps({ resolveSession, getConfluencePageReport }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/confluence-pages", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("returns 503 over a real socket when the use case rejects with a generic (e.g. GetDocumentSummaries) failure", async () => {
    const resolveSession = {
      execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
    };
    const getConfluencePageReport = { execute: vi.fn(async () => Promise.reject(new Error("indexing unavailable"))) };
    const server = await startServer(buildDeps({ resolveSession, getConfluencePageReport }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/confluence-pages", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "unavailable" });
  });
});
