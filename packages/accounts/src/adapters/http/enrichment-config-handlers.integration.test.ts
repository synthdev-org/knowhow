// docs/plans/plan-improve-code-indexing.md Phase 3's transport integration
// tests for `GET /api/accounts/enrichment-config` and
// `PUT /api/accounts/enrichment-config` — mirrors
// connector-health-handlers.integration.test.ts's own shape exactly (real
// `node:http` socket via `server.listen(0, "127.0.0.1")`, real `fetch()`
// round trips, `afterEach(close)`), NOT wiki-export-handlers.test.ts's
// fake-req/res dispatch style (that file is never wired into a real
// `accounts-http-server` instance). Every use case in `AccountsServerDeps`
// stays FAKED throughout (rule-testing rule 7 — the real-Postgres proof
// lives in indexing/'s own `pg-enrichment-layer-config-store.integration.test.ts`,
// which this file does not duplicate — this phase's own Acceptance note:
// "this phase's transport-level suite fakes the use cases... so it proves
// routing/authz/contract shape, not RLS"); what THIS file proves is each
// route's real transport wiring — a genuine 401/200/403/400 observed over
// the wire, not a direct-dispatch call.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EnrichmentLayerConfigView } from "@knowhow/indexing";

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

const MEMBER_SESSION = { ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "member" as const, sessionId: "session-1" };
const ADMIN_SESSION = { ok: true as const, userId: "user-2", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-2" };

const DEFAULT_CODE_VIEW: EnrichmentLayerConfigView = {
  source: "code",
  layer2Enabled: false,
  layer4Enabled: false,
  layer2IsDefault: true,
  layer4IsDefault: true,
};

describe("GET /api/accounts/enrichment-config — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config?source=code", server.baseURL));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 200 with the mapped config over a real socket, for a member session", async () => {
    const resolveSession = { execute: vi.fn(async () => MEMBER_SESSION) };
    const getEnrichmentLayerConfig = { execute: vi.fn(async () => DEFAULT_CODE_VIEW) };
    const server = await startServer(buildDeps({ resolveSession, getEnrichmentLayerConfig }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config?source=code", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enrichmentLayerConfig: DEFAULT_CODE_VIEW });
    expect(getEnrichmentLayerConfig.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-1", source: "code" });
  });

  it("returns 400 when the source query parameter is missing", async () => {
    const resolveSession = { execute: vi.fn(async () => MEMBER_SESSION) };
    const server = await startServer(buildDeps({ resolveSession }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument", field: "source" });
  });

  it("returns 400 when the source query parameter is empty", async () => {
    const resolveSession = { execute: vi.fn(async () => MEMBER_SESSION) };
    const server = await startServer(buildDeps({ resolveSession }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config?source=", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument", field: "source" });
  });
});

describe("PUT /api/accounts/enrichment-config — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config", server.baseURL), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "code", layer2Enabled: true }),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("returns 403 over a real socket when a member session issues a PUT", async () => {
    const resolveSession = { execute: vi.fn(async () => MEMBER_SESSION) };
    const updateEnrichmentLayerConfig = { execute: vi.fn(async () => Promise.reject(new ForbiddenError("manage", "EnrichmentLayerConfig"))) };
    const server = await startServer(buildDeps({ resolveSession, updateEnrichmentLayerConfig }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config", server.baseURL), {
      method: "PUT",
      headers: { cookie: "knowhow_session=tok", "content-type": "application/json" },
      body: JSON.stringify({ source: "code", layer2Enabled: true }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("returns 400 for an empty PUT body (neither field set)", async () => {
    const resolveSession = { execute: vi.fn(async () => ADMIN_SESSION) };
    const updateEnrichmentLayerConfig = { execute: vi.fn(async () => DEFAULT_CODE_VIEW) };
    const server = await startServer(buildDeps({ resolveSession, updateEnrichmentLayerConfig }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config", server.baseURL), {
      method: "PUT",
      headers: { cookie: "knowhow_session=tok", "content-type": "application/json" },
      body: JSON.stringify({ source: "code" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
    expect(updateEnrichmentLayerConfig.execute).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid (empty) source in the PUT body", async () => {
    const resolveSession = { execute: vi.fn(async () => ADMIN_SESSION) };
    const server = await startServer(buildDeps({ resolveSession }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/enrichment-config", server.baseURL), {
      method: "PUT",
      headers: { cookie: "knowhow_session=tok", "content-type": "application/json" },
      body: JSON.stringify({ source: "", layer2Enabled: true }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument" });
  });

  it("admin PUT then GET round-trips over real sockets", async () => {
    const resolveSession = { execute: vi.fn(async () => ADMIN_SESSION) };
    const updatedView: EnrichmentLayerConfigView = {
      source: "code",
      layer2Enabled: true,
      layer4Enabled: false,
      layer2IsDefault: false,
      layer4IsDefault: false,
    };
    const updateEnrichmentLayerConfig = { execute: vi.fn(async () => updatedView) };
    const getEnrichmentLayerConfig = { execute: vi.fn(async () => updatedView) };
    const server = await startServer(buildDeps({ resolveSession, updateEnrichmentLayerConfig, getEnrichmentLayerConfig }));
    close = server.close;

    const putResponse = await fetch(new URL("/api/accounts/enrichment-config", server.baseURL), {
      method: "PUT",
      headers: { cookie: "knowhow_session=tok", "content-type": "application/json" },
      body: JSON.stringify({ source: "code", layer2Enabled: true }),
    });

    expect(putResponse.status).toBe(200);
    expect(await putResponse.json()).toEqual({ enrichmentLayerConfig: updatedView });
    expect(updateEnrichmentLayerConfig.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      source: "code",
      layer2Enabled: true,
      layer4Enabled: undefined,
    });

    const getResponse = await fetch(new URL("/api/accounts/enrichment-config?source=code", server.baseURL), {
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(getResponse.status).toBe(200);
    expect(await getResponse.json()).toEqual({ enrichmentLayerConfig: updatedView });
    expect(getEnrichmentLayerConfig.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", source: "code" });
  });
});
