// HTTP-mapping unit tests for the indexing-policy routes (docs/plans/
// plan-container-indexing-policy.md Phase 4): real node:http socket, every use
// case faked — proves routing, session -> use-case input, and error -> status.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { createAccountsServer, MAX_BODY_BYTES, type AccountsServerDeps } from "./accounts-http-server.js";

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

const ADMIN_SESSION = { ok: true as const, userId: "user-2", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-2" };
const POLICY = { source: "code", containerKey: "chaptered", llmEnrichment: false, layer2Enabled: null, layer4Enabled: null, updatedAt: "t", matchedDocumentCount: 2 };

function policyDeps(overrides: Record<string, unknown> = {}) {
  return {
    getIndexingPolicies: { execute: vi.fn(async () => ({ policies: [POLICY], stampedContainers: [], stampedContainersTruncated: false, unstampedDocumentCounts: { code: 0 } })) },
    setContainerIndexingPolicy: { execute: vi.fn(async () => ({ policy: POLICY, stampsPending: false })) },
    deleteContainerIndexingPolicy: { execute: vi.fn(async () => ({ stampsPending: false })) },
    getTenantIndexingDefault: { execute: vi.fn(async () => ({ llmEnrichmentDefault: true })) },
    setTenantIndexingDefault: { execute: vi.fn(async (i: { llmEnrichmentDefault: boolean }) => ({ llmEnrichmentDefault: i.llmEnrichmentDefault, stampsPending: false })) },
    ...overrides,
  };
}

describe("indexing-policy routes — HTTP mapping", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(deps: Partial<AccountsServerDeps>) {
    const server = createAccountsServer(buildDeps({ resolveSession: { execute: vi.fn(async () => ADMIN_SESSION) }, ...deps }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    return (method: string, path: string, body?: unknown) =>
      fetch(base + path, { method, headers: { cookie: "knowhow_session=tok", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  it("returns 401 without a session cookie", async () => {
    const policy = policyDeps();
    const server = createAccountsServer(buildDeps({ indexingPolicy: policy }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const res = await fetch(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/api/accounts/indexing-policies`);
    expect(res.status).toBe(401);
  });

  it("404s when the indexingPolicy group is not wired", async () => {
    const call = await start({});
    expect((await call("GET", "/api/accounts/indexing-policies")).status).toBe(404);
  });

  it("passes session identity (never a body tenant) to the set use case and returns its result", async () => {
    const policy = policyDeps();
    const call = await start({ indexingPolicy: policy });
    const res = await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "chaptered", llmEnrichment: false, tenantId: "evil" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ policy: POLICY, stampsPending: false });
    expect(policy.setContainerIndexingPolicy.execute).toHaveBeenCalledWith(
      expect.objectContaining({ actingRole: "admin", actingUserId: "user-2", tenantId: "tenant-1", source: "code", containerKey: "chaptered", llmEnrichment: false }),
    );
  });

  it("keeps omitted (undefined = keep) and explicit null (clear) distinct, and a null-only body is accepted", async () => {
    const policy = policyDeps();
    const call = await start({ indexingPolicy: policy });
    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k", layer2Enabled: true, layer4Enabled: null })).status).toBe(200);
    expect(policy.setContainerIndexingPolicy.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ llmEnrichment: undefined, layer2Enabled: true, layer4Enabled: null }),
    );
    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k", llmEnrichment: null })).status).toBe(200);
    expect(policy.setContainerIndexingPolicy.execute).toHaveBeenLastCalledWith(expect.objectContaining({ llmEnrichment: null, layer2Enabled: undefined }));
  });

  it("rejects a body with no flag key at all (400)", async () => {
    const policy = policyDeps();
    const call = await start({ indexingPolicy: policy });
    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k" })).status).toBe(400);
    expect(policy.setContainerIndexingPolicy.execute).not.toHaveBeenCalled();
  });

  it("serialises a null policy (all-NULL merge deleted the row)", async () => {
    const policy = policyDeps();
    (policy.setContainerIndexingPolicy.execute as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ policy: null, stampsPending: false });
    const call = await start({ indexingPolicy: policy });
    const res = await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k", llmEnrichment: null });
    expect(await res.json()).toEqual({ policy: null, stampsPending: false });
  });

  it.each([
    ["ValidationError -> 400 validation_failed", new ValidationError("source", "bad"), 400, { error: "validation_failed", field: "source" }],
    ["ForbiddenError -> 403", new ForbiddenError("manage", "IndexingPolicy"), 403, { error: "forbidden" }],
    ["unknown error -> 503", new Error("db down"), 503, { error: "unavailable" }],
  ])("maps %s", async (_n, error, status, body) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const policy = policyDeps({ setContainerIndexingPolicy: { execute: vi.fn(async () => Promise.reject(error)) } });
    const call = await start({ indexingPolicy: policy });
    const res = await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k", llmEnrichment: true });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
  });

  it("rejects wire-invalid bodies and query strings with 400 before any use case runs", async () => {
    const policy = policyDeps();
    const call = await start({ indexingPolicy: policy });
    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k" })).status).toBe(400);
    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "", llmEnrichment: true })).status).toBe(400);
    const tooLong = await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "k".repeat(513), llmEnrichment: true });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ error: "invalid_argument" });
    expect((await call("DELETE", "/api/accounts/indexing-policies?source=code")).status).toBe(400);
    expect((await call("PUT", "/api/accounts/indexing-default", { llmEnrichmentDefault: "no" })).status).toBe(400);
    expect(policy.setContainerIndexingPolicy.execute).not.toHaveBeenCalled();
    expect(policy.deleteContainerIndexingPolicy.execute).not.toHaveBeenCalled();
    expect(policy.setTenantIndexingDefault.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["GET", "/api/accounts/indexing-policies"],
    ["PUT", "/api/accounts/indexing-policies"],
    ["DELETE", "/api/accounts/indexing-policies?source=code&containerKey=k"],
    ["GET", "/api/accounts/indexing-default"],
    ["PUT", "/api/accounts/indexing-default"],
  ])("returns 401 for %s %s without a session cookie", async (method, path) => {
    const policy = policyDeps();
    const server = createAccountsServer(buildDeps({ indexingPolicy: policy }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const res = await fetch(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}${path}`, { method });
    expect(res.status).toBe(401);
  });

  it.each([
    ["GET", "/api/accounts/indexing-policies", "getIndexingPolicies", undefined],
    ["DELETE", "/api/accounts/indexing-policies?source=code&containerKey=k", "deleteContainerIndexingPolicy", undefined],
    ["GET", "/api/accounts/indexing-default", "getTenantIndexingDefault", undefined],
    ["PUT", "/api/accounts/indexing-default", "setTenantIndexingDefault", { llmEnrichmentDefault: false }],
  ])("maps a use-case ForbiddenError to 403 and an unknown error to 503 for %s %s", async (method, path, useCase, body) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fail = (error: Error) => policyDeps({ [useCase]: { execute: vi.fn(async () => Promise.reject(error)) } });
    const forbidden = await start({ indexingPolicy: fail(new ForbiddenError("manage", "IndexingPolicy")) });
    expect((await forbidden(method, path, body)).status).toBe(403);
    await close?.();
    const down = await start({ indexingPolicy: fail(new Error("db down")) });
    expect((await down(method, path, body)).status).toBe(503);
  });

  it("answers 400 for a malformed JSON body and 413 for an oversized one, before any use case runs", async () => {
    const policy = policyDeps();
    const server = createAccountsServer(buildDeps({ resolveSession: { execute: vi.fn(async () => ADMIN_SESSION) }, indexingPolicy: policy }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}/api/accounts/indexing-policies`;
    const headers = { cookie: "knowhow_session=tok", "content-type": "application/json" };
    const malformed = await fetch(url, { method: "PUT", headers, body: "{not json" });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid_argument" });
    const oversized = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ source: "code", containerKey: "x".repeat(MAX_BODY_BYTES + 1_000), llmEnrichment: true }) });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "payload_too_large" });
    expect(policy.setContainerIndexingPolicy.execute).not.toHaveBeenCalled();
  });

  it("routes DELETE and the tenant default GET/PUT to their use cases", async () => {
    const policy = policyDeps();
    const call = await start({ indexingPolicy: policy });
    expect((await call("DELETE", "/api/accounts/indexing-policies?source=code&containerKey=chaptered")).status).toBe(200);
    expect(policy.deleteContainerIndexingPolicy.execute).toHaveBeenCalledWith(expect.objectContaining({ source: "code", containerKey: "chaptered", actingUserId: "user-2" }));
    expect(await (await call("GET", "/api/accounts/indexing-default")).json()).toEqual({ llmEnrichmentDefault: true });
    expect(await (await call("PUT", "/api/accounts/indexing-default", { llmEnrichmentDefault: false })).json()).toEqual({ llmEnrichmentDefault: false, stampsPending: false });
    expect((await call("GET", "/api/accounts/indexing-policies")).status).toBe(200);
  });
});
