// Driven through the real `createAccountsServer` dispatch (fake use cases,
// no TCP socket) — mirrors webhook-handlers.test.ts's own harness and
// rationale: the routing/session wiring under test lives partly in
// accounts-http-server.ts's dispatch and partly in conflict-handlers.ts's
// route functions, so exercising them together through one real server is
// what actually proves the wiring.
//
// Focus: conflict-handlers.ts's OWN `mapUseCaseError` — specifically the
// `ConflictAlreadyResolvedError` -> 409 mapping this file adds that no
// sibling handler file needs (its own header comment). Previously untested
// (plan-audit finding, acceptance criterion 9) — every OTHER handler file in
// this package has its own `*-handlers.test.ts`; this one didn't.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConflictAlreadyResolvedError } from "@knowhow/indexing";

import { ForbiddenError } from "../../domain/errors.js";
import { createAccountsServer, MAX_BODY_BYTES, type AccountsServerDeps } from "./accounts-http-server.js";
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
  rawBody?: string;
  remoteAddress?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const chunks =
    opts.rawBody !== undefined
      ? [Buffer.from(opts.rawBody)]
      : opts.body === undefined
        ? []
        : [Buffer.from(JSON.stringify(opts.body))];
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

const SESSION_COOKIE_HEADER = { cookie: `${SESSION_COOKIE_NAME}=tok` };

afterEach(() => {
  vi.restoreAllMocks();
});

// --- POST /api/accounts/conflicts/{id}/dismiss ---------------------------

describe("POST /api/accounts/conflicts/{id}/dismiss", () => {
  it("returns 401 unauthenticated when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/conflicts/conflict-1/dismiss", method: "POST", body: { note: "n" } });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("maps an unexpected resolveSession rejection (not an AccountsAuthError) to 503, named with this route, never calling dismissConflict", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("session store unreachable");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const dismissConflict = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "n" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: conflicts failed — use case rejected", boom);
    expect(dismissConflict.execute).not.toHaveBeenCalled();
  });

  it("maps ConflictAlreadyResolvedError to 409 'already_resolved' (acceptance criterion 9 — race/already-acted-on)", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const dismissConflict = { execute: vi.fn().mockRejectedValue(new ConflictAlreadyResolvedError("conflict-1", "dismissed")) };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "already handled" },
    });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "already_resolved" });
  });

  it("maps ForbiddenError to 403 (non-admin member)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const dismissConflict = { execute: vi.fn().mockRejectedValue(new ForbiddenError("dismiss", "FactConflict")) };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "not allowed" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("maps an unrecognized use-case rejection to 503 'unavailable' (never a bare 500) and logs it", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const dismissConflict = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "n" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: conflicts failed — use case rejected", boom);
  });

  it("returns 204 on success and calls DismissConflict with actingRole/tenantId/conflictId/note", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", role: "admin" });
    const dismissConflict = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-7/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "not a real conflict" },
    });

    expect(res.status).toBe(204);
    expect(dismissConflict.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-9",
      conflictId: "conflict-7",
      note: "not a real conflict",
    });
  });

  it("returns 400 invalid_argument (field: note) when note is missing", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const dismissConflict = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {},
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "note" });
    expect(dismissConflict.execute).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_argument (field: note) when note is an empty string", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const dismissConflict = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "" },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "note" });
  });

  it("returns 400 invalid_argument for a malformed JSON body", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const dismissConflict = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: "{not valid json",
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(dismissConflict.execute).not.toHaveBeenCalled();
  });

  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, never calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const dismissConflict = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, dismissConflict });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-1/dismiss",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ note: "n".repeat(MAX_BODY_BYTES + 1_000) }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
    expect(dismissConflict.execute).not.toHaveBeenCalled();
  });
});

// --- POST /api/accounts/conflicts/{id}/revert -----------------------------

describe("POST /api/accounts/conflicts/{id}/revert", () => {
  it("returns 401 unauthenticated when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/conflicts/conflict-2/revert", method: "POST", body: { note: "n" } });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("maps an unexpected resolveSession rejection (not an AccountsAuthError) to 503, named with this route, never calling revertResolution", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("session store unreachable");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const revertResolution = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-2/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "n" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: conflicts failed — use case rejected", boom);
    expect(revertResolution.execute).not.toHaveBeenCalled();
  });

  it("maps ConflictAlreadyResolvedError to 409 'already_resolved'", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const revertResolution = { execute: vi.fn().mockRejectedValue(new ConflictAlreadyResolvedError("conflict-2", "reverted")) };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-2/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "already reverted" },
    });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "already_resolved" });
  });

  it("maps ForbiddenError to 403 (non-admin member)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const revertResolution = { execute: vi.fn().mockRejectedValue(new ForbiddenError("revert", "FactConflict")) };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-2/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "not allowed" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("maps an unrecognized use-case rejection to 503 'unavailable' (never a bare 500) and logs it", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const revertResolution = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-2/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "n" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: conflicts failed — use case rejected", boom);
  });

  it("returns 204 on success and calls RevertResolution with actingRole/tenantId/conflictId/note", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", role: "admin" });
    const revertResolution = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-7/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { note: "narrowing was wrong" },
    });

    expect(res.status).toBe(204);
    expect(revertResolution.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-9",
      conflictId: "conflict-7",
      note: "narrowing was wrong",
    });
  });

  it("returns 400 invalid_argument (field: note) when note is missing", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const revertResolution = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-2/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {},
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "note" });
    expect(revertResolution.execute).not.toHaveBeenCalled();
  });

  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, never calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const revertResolution = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, revertResolution });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts/conflict-2/revert",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ note: "n".repeat(MAX_BODY_BYTES + 1_000) }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
    expect(revertResolution.execute).not.toHaveBeenCalled();
  });
});

// --- GET /api/accounts/conflicts ------------------------------------------

const SUMMARY_FIXTURE = {
  id: "conflict-1",
  factA: { ref: { type: "chunk", id: "fact-a" }, excerpt: "excerpt A" },
  factB: { ref: { type: "proposition", id: "fact-b" }, excerpt: "excerpt B" },
  disposition: "unresolved" as const,
  reasoning: "insufficient evidence",
  detectedAt: "2026-01-01T00:00:00.000Z",
  status: "active" as const,
  resolvedAt: null,
};

describe("GET /api/accounts/conflicts", () => {
  it("returns 401 unauthenticated when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/conflicts", method: "GET" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("maps an unexpected resolveSession rejection (not an AccountsAuthError) to 503, named with this route, never calling listConflicts", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("session store unreachable");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const listConflicts = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/conflicts", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: conflicts failed — use case rejected", boom);
    expect(listConflicts.execute).not.toHaveBeenCalled();
  });

  it("with no query params, uses the default limit and maps the full response shape", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", role: "member" });
    const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [SUMMARY_FIXTURE] }) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts",
      method: "GET",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(200);
    expect(listConflicts.execute).toHaveBeenCalledWith({
      actingRole: "member",
      tenantId: "tenant-9",
      disposition: undefined,
      status: undefined,
      limit: 20,
      cursor: undefined,
    });
    expect(JSON.parse(res.body)).toEqual({
      conflicts: [
        {
          id: "conflict-1",
          factA: { ref: { type: "chunk", id: "fact-a" }, excerpt: "excerpt A" },
          factB: { ref: { type: "proposition", id: "fact-b" }, excerpt: "excerpt B" },
          disposition: "unresolved",
          reasoning: "insufficient evidence",
          detectedAt: "2026-01-01T00:00:00.000Z",
          status: "active",
          resolvedAt: null,
        },
      ],
    });
  });

  it("omits nextCursor from the response when the use case doesn't return one", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [] }) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/conflicts", method: "GET", headers: SESSION_COOKIE_HEADER });

    const parsed = JSON.parse(res.body);
    expect(parsed).toEqual({ conflicts: [] });
    expect("nextCursor" in parsed).toBe(false);
  });

  it("includes nextCursor in the response when the use case returns one", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [], nextCursor: "opaque-cursor" }) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/conflicts", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(JSON.parse(res.body)).toEqual({ conflicts: [], nextCursor: "opaque-cursor" });
  });

  it("passes disposition/status/limit/cursor query params through to the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-3", role: "admin" });
    const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [] }) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    await dispatch(server, {
      url: "/api/accounts/conflicts?disposition=split_scope&status=dismissed&limit=5&cursor=abc123",
      method: "GET",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(listConflicts.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-3",
      disposition: "split_scope",
      status: "dismissed",
      limit: 5,
      cursor: "abc123",
    });
  });

  it.each(["supersede", "split_scope", "unresolved"] as const)(
    "accepts disposition=%s as a valid filter value",
    async (disposition) => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [] }) };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, {
        url: `/api/accounts/conflicts?disposition=${disposition}`,
        method: "GET",
        headers: SESSION_COOKIE_HEADER,
      });

      expect(res.status).toBe(200);
      expect(listConflicts.execute).toHaveBeenCalledWith(expect.objectContaining({ disposition }));
    },
  );

  it.each(["active", "dismissed", "reverted"] as const)("accepts status=%s as a valid filter value", async (status) => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [] }) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: `/api/accounts/conflicts?status=${status}`,
      method: "GET",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(200);
    expect(listConflicts.execute).toHaveBeenCalledWith(expect.objectContaining({ status }));
  });

  it("returns 400 invalid_argument (field: disposition) for an unrecognized disposition value", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const listConflicts = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts?disposition=not-a-real-disposition",
      method: "GET",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "disposition" });
    expect(listConflicts.execute).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_argument (field: status) for an unrecognized status value", async () => {
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const listConflicts = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/conflicts?status=not-a-real-status",
      method: "GET",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "status" });
    expect(listConflicts.execute).not.toHaveBeenCalled();
  });

  describe("limit validation", () => {
    it("returns 400 invalid_argument (field: limit) for a non-numeric limit", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn() };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, {
        url: "/api/accounts/conflicts?limit=not-a-number",
        method: "GET",
        headers: SESSION_COOKIE_HEADER,
      });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
    });

    it("returns 400 invalid_argument (field: limit) for a decimal limit (regression: Number.parseInt used to truncate '5.9' to 5 and accept it)", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn() };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=5.9", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
      expect(listConflicts.execute).not.toHaveBeenCalled();
    });

    it("returns 400 invalid_argument (field: limit) for a garbage-suffixed limit (regression: Number.parseInt used to truncate '5abc' to 5 and accept it)", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn() };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=5abc", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
      expect(listConflicts.execute).not.toHaveBeenCalled();
    });

    it("returns 400 invalid_argument (field: limit) for limit=0", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn() };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=0", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
    });

    it("returns 400 invalid_argument (field: limit) for a negative limit", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn() };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=-1", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
    });

    it("returns 400 invalid_argument (field: limit) for limit=101, just above the 100 cap", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn() };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=101", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
      expect(listConflicts.execute).not.toHaveBeenCalled();
    });

    it("accepts limit=100 exactly — the cap is inclusive, not exclusive", async () => {
      const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
      const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [] }) };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=100", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(200);
      expect(listConflicts.execute).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));
    });

    it("accepts limit=1 exactly — the floor is inclusive, not exclusive", async () => {
      const resolveSession = fakeResolvedSession({ role: "admin" });
      const listConflicts = { execute: vi.fn().mockResolvedValue({ items: [] }) };
      const deps = fakeDeps({ resolveSession, listConflicts });
      const { server } = createAccountsServer(deps);

      const res = await dispatch(server, { url: "/api/accounts/conflicts?limit=1", method: "GET", headers: SESSION_COOKIE_HEADER });

      expect(res.status).toBe(200);
      expect(listConflicts.execute).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));
    });
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const listConflicts = { execute: vi.fn().mockRejectedValue(new ForbiddenError("list", "FactConflict")) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/conflicts", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("maps an unrecognized use-case rejection to 503 'unavailable' (never a bare 500) and logs it", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = fakeResolvedSession({ role: "admin" });
    const listConflicts = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, listConflicts });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/conflicts", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: conflicts failed — use case rejected", boom);
  });
});
