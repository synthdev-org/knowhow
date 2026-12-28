// agent-key routes driven through the real createAccountsServer dispatch with fake
// use cases (same harness as webhook-handlers.test.ts).
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Meter } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentKeyLimitReachedError } from "@knowhow/identity";

import { ForbiddenError, ValidationError } from "../../domain/errors.js";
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
  /** Bypasses `JSON.stringify(body)` to send an already-serialized (and
   * possibly malformed, or oversized) payload verbatim — used to exercise
   * `readBodyOrFail`'s catch branches directly, which a well-formed `body`
   * value can never reach for the malformed-JSON case. */
  rawBody?: string;
  remoteAddress?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const chunks = opts.rawBody !== undefined ? [Buffer.from(opts.rawBody)] : opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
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

/** A fake `Meter` recording every `Counter` it creates, keyed by name, so a
 * test can assert on `.add` calls without a real OTel SDK (rule-testing
 * rule 4 — fakes/mocks only at ports; `Meter` is exactly that port here).
 * Mirrors auth-handlers.test.ts's own `fakeMeter`. */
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
const RAW_TOKEN = "knk_raw-secret";

const ISSUED = { id: "key-1", token: RAW_TOKEN, tenantId: "tenant-1", userId: "user-1", displayName: "Ada", expiresAt: "2027-03-01T00:00:00.000Z", memoryWrite: true };
const SUMMARY = { id: "key-1", tenantId: "tenant-1", userId: "user-1", displayName: "Ada", status: "active" as const, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2027-03-01T00:00:00.000Z", lastUsedAt: null, memoryWrite: false };

function agentKeys(overrides: Partial<NonNullable<AccountsServerDeps["agentKeys"]>> = {}) {
  return {
    issueAgentKey: { execute: vi.fn().mockResolvedValue(ISSUED) },
    listAgentKeys: { execute: vi.fn().mockResolvedValue([SUMMARY]) },
    revokeAgentKey: { execute: vi.fn().mockResolvedValue(undefined) },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agent-key routes", () => {
  it("404s when the agentKeys group is not wired", async () => {
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession() }));
    const res = await dispatch(server, { url: "/api/accounts/agent-keys", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(404);
  });

  it("401s without a session", async () => {
    const { server } = createAccountsServer(fakeDeps({ agentKeys: agentKeys() }));
    const res = await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", body: {} });
    expect(res.status).toBe(401);
  });

  it("issues with the session's user and tenant (never the body's) and returns the token once", async () => {
    const keys = agentKeys();
    const { server } = createAccountsServer(fakeDeps({ agentKeys: keys, resolveSession: fakeResolvedSession({ role: "member" }) }));
    const res = await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { displayName: "Ada", userId: "evil", tenantId: "evil" } });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ id: "key-1", token: RAW_TOKEN, displayName: "Ada", expiresAt: ISSUED.expiresAt, memoryWrite: true });
    expect(keys.issueAgentKey.execute).toHaveBeenCalledWith({ actingRole: "member", actingUserId: "user-1", tenantId: "tenant-1", displayName: "Ada", memoryWrite: false });
  });

  it("passes memoryWrite true from the body to the use case", async () => {
    const keys = agentKeys();
    const { server } = createAccountsServer(fakeDeps({ agentKeys: keys, resolveSession: fakeResolvedSession({ role: "member" }) }));
    await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { memoryWrite: true } });
    expect(keys.issueAgentKey.execute).toHaveBeenCalledWith(expect.objectContaining({ memoryWrite: true }));
  });

  it("maps validation, forbidden and limit errors", async () => {
    const cases: Array<[Error, number, unknown]> = [
      [new ValidationError("displayName", "bad"), 400, { error: "validation_failed", field: "displayName" }],
      [new ForbiddenError("create", "AgentKey"), 403, { error: "forbidden" }],
      [new AgentKeyLimitReachedError(), 409, { error: "agent_key_limit_reached" }],
    ];
    for (const [error, status, body] of cases) {
      const keys = agentKeys({ issueAgentKey: { execute: vi.fn().mockRejectedValue(error) } });
      const { server } = createAccountsServer(fakeDeps({ agentKeys: keys, resolveSession: fakeResolvedSession() }));
      const res = await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: {} });
      expect(res.status).toBe(status);
      expect(JSON.parse(res.body)).toEqual(body);
    }
  });

  it("returns 429 once the per-tenant issue bucket (capacity 20) is exhausted and counts the rejection", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const keys = agentKeys();
    const { server } = createAccountsServer(fakeDeps({ agentKeys: keys, resolveSession: fakeResolvedSession(), now: () => 0, meter }));
    for (let i = 0; i < 20; i++) {
      expect((await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: {} })).status).toBe(201);
    }
    const res = await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: {} });
    expect(res.status).toBe(429);
    expect(keys.issueAgentKey.execute).toHaveBeenCalledTimes(20);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "agent-keys" });
  });

  it("rejects an oversized displayName body field", async () => {
    const { server } = createAccountsServer(fakeDeps({ agentKeys: agentKeys(), resolveSession: fakeResolvedSession() }));
    const res = await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: { displayName: "x".repeat(401) } });
    expect(res.status).toBe(400);
  });

  it("lists keys as DTOs without tenantId, hash or token", async () => {
    const { server } = createAccountsServer(fakeDeps({ agentKeys: agentKeys(), resolveSession: fakeResolvedSession({ role: "admin" }) }));
    const res = await dispatch(server, { url: "/api/accounts/agent-keys", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ agentKeys: [{ id: "key-1", userId: "user-1", displayName: "Ada", status: "active", createdAt: SUMMARY.createdAt, expiresAt: SUMMARY.expiresAt, lastUsedAt: null, memoryWrite: false }] });
  });

  it("revokes with 204 and 403s a forbidden revoke", async () => {
    const keys = agentKeys();
    const { server } = createAccountsServer(fakeDeps({ agentKeys: keys, resolveSession: fakeResolvedSession({ role: "member" }) }));
    const ok = await dispatch(server, { url: "/api/accounts/agent-keys/key%2D1", method: "DELETE", headers: SESSION_COOKIE_HEADER });
    expect(ok.status).toBe(204);
    expect(keys.revokeAgentKey.execute).toHaveBeenCalledWith({ actingRole: "member", actingUserId: "user-1", tenantId: "tenant-1", keyId: "key-1" });

    const denied = agentKeys({ revokeAgentKey: { execute: vi.fn().mockRejectedValue(new ForbiddenError("revoke", "AgentKey")) } });
    const { server: server2 } = createAccountsServer(fakeDeps({ agentKeys: denied, resolveSession: fakeResolvedSession({ role: "member" }) }));
    expect((await dispatch(server2, { url: "/api/accounts/agent-keys/other", method: "DELETE", headers: SESSION_COOKIE_HEADER })).status).toBe(403);
  });

  it("never logs the raw token on issue", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { server } = createAccountsServer(fakeDeps({ agentKeys: agentKeys(), resolveSession: fakeResolvedSession() }));
    await dispatch(server, { url: "/api/accounts/agent-keys", method: "POST", headers: SESSION_COOKIE_HEADER, body: {} });
    expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(RAW_TOKEN);
  });
});

describe("admin delete-by-ref route (D6)", () => {
  const UUID = "11111111-1111-4111-8111-111111111111";
  const wire = (role: "admin" | "member", execute = vi.fn().mockResolvedValue(undefined)) =>
    ({ execute, ...createAccountsServer(fakeDeps({ agentKeys: agentKeys({ deleteAgentNote: { execute } }), resolveSession: fakeResolvedSession({ role }) })) });

  it("404s when the use case is not wired (flag off)", async () => {
    const { server } = createAccountsServer(fakeDeps({ agentKeys: agentKeys(), resolveSession: fakeResolvedSession() }));
    const res = await dispatch(server, { url: `/api/accounts/agent-notes/${UUID}/k`, method: "DELETE", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(404);
  });

  it("401s without a session", async () => {
    const { server } = createAccountsServer(fakeDeps({ agentKeys: agentKeys({ deleteAgentNote: { execute: vi.fn() } }) }));
    const res = await dispatch(server, { url: `/api/accounts/agent-notes/${UUID}/k`, method: "DELETE" });
    expect(res.status).toBe(401);
  });

  it("204s, passes the ref from the path and the tenant from the session, and ignores any body", async () => {
    const { server, execute } = wire("admin");
    const res = await dispatch(server, { url: `/api/accounts/agent-notes/${UUID}/a%2Fb.c`, method: "DELETE", headers: SESSION_COOKIE_HEADER, body: { tenantId: "evil", authorUuid: "evil" } });
    expect(res.status).toBe(204);
    expect(execute).toHaveBeenCalledWith({ actingRole: "admin", actingUserId: "user-1", tenantId: "tenant-1", authorUuid: UUID, key: "a/b.c" });
  });

  it("maps ForbiddenError to 403", async () => {
    const { server } = wire("member", vi.fn().mockRejectedValue(new ForbiddenError("delete", "AgentNote")));
    const res = await dispatch(server, { url: `/api/accounts/agent-notes/${UUID}/k`, method: "DELETE", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(403);
  });

  it.each([["not-a-uuid", "k"], [UUID, "BAD KEY"], [UUID, "%E0%A4%A"]])("400s a malformed ref (%s, %s) without calling the use case", async (author, key) => {
    const { server, execute } = wire("admin");
    const res = await dispatch(server, { url: `/api/accounts/agent-notes/${author}/${key}`, method: "DELETE", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it("503s when the push fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { server } = wire("admin", vi.fn().mockRejectedValue(new Error("down")));
    const res = await dispatch(server, { url: `/api/accounts/agent-notes/${UUID}/k`, method: "DELETE", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(503);
  });
});
