// docs/specs/spec-llm-usage-dashboard.md Decision 1-4's unit test coverage
// for `GET /api/accounts/llm-usage/{summary,total-cost,entries,entries/
// export.csv}`, driven through the real `createAccountsServer` dispatch
// (fake use cases, no TCP socket) — mirrors connector-health-handlers.test.ts's
// own harness and rationale. Real-socket transport proof (401/200/403/429
// over the wire, multi-page CSV streaming, mid-stream-throw and
// client-disconnect failure paths) lives in
// llm-usage-handlers.integration.test.ts instead (rule-testing rule 7).
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MalformedCursorError, TenantUnusableError, UsageEntriesLimitExceededError } from "@knowhow/llm-usage";

import { ForbiddenError } from "../../domain/errors.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { escapeContentDispositionFilename, parseDateRangeQuery, writeAndAwaitDrain } from "./llm-usage-handlers.js";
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

const RANGE = "from=2026-08-01T00%3A00%3A00.000Z&to=2026-08-08T00%3A00%3A00.000Z";
const WIDE_RANGE = "from=2026-01-01T00%3A00%3A00.000Z&to=2026-06-01T00%3A00%3A00.000Z"; // > 90 days

describe("parseDateRangeQuery", () => {
  it("rejects a missing from/to", () => {
    expect(parseDateRangeQuery(new URL("https://internal/x?to=2026-08-08T00:00:00.000Z"), { enforce90DayCap: true })).toEqual({
      failure: { error: "invalid_argument", field: "from" },
    });
    expect(parseDateRangeQuery(new URL("https://internal/x?from=2026-08-01T00:00:00.000Z"), { enforce90DayCap: true })).toEqual({
      failure: { error: "invalid_argument", field: "to" },
    });
  });

  it("rejects an unparseable from/to", () => {
    expect(parseDateRangeQuery(new URL("https://internal/x?from=not-a-date&to=2026-08-08T00:00:00.000Z"), { enforce90DayCap: true })).toEqual({
      failure: { error: "invalid_argument", field: "from" },
    });
    expect(parseDateRangeQuery(new URL("https://internal/x?from=2026-08-01T00:00:00.000Z&to=not-a-date"), { enforce90DayCap: true })).toEqual({
      failure: { error: "invalid_argument", field: "to" },
    });
  });

  it("rejects a from/to with no timezone designator instead of ambiguously parsing it as local time (code-review finding)", () => {
    expect(
      parseDateRangeQuery(new URL("https://internal/x?from=2026-08-01T00%3A00%3A00.000&to=2026-08-08T00%3A00%3A00.000Z"), { enforce90DayCap: true }),
    ).toEqual({
      failure: { error: "invalid_argument", field: "from" },
    });
    expect(
      parseDateRangeQuery(new URL("https://internal/x?from=2026-08-01T00%3A00%3A00.000Z&to=2026-08-08T00%3A00%3A00.000"), { enforce90DayCap: true }),
    ).toEqual({
      failure: { error: "invalid_argument", field: "to" },
    });
  });

  it("accepts a from/to with an explicit non-Z offset instead of only 'Z' (code-review finding)", () => {
    expect(
      parseDateRangeQuery(new URL("https://internal/x?from=2026-08-01T00%3A00%3A00.000%2B00%3A00&to=2026-08-08T00%3A00%3A00.000Z"), {
        enforce90DayCap: true,
      }),
    ).toEqual({
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
    });
  });

  it("rejects an inverted range (to before from), regardless of enforce90DayCap", () => {
    const inverted = "from=2026-08-20T00%3A00%3A00.000Z&to=2026-08-01T00%3A00%3A00.000Z";
    expect(parseDateRangeQuery(new URL(`https://internal/x?${inverted}`), { enforce90DayCap: true })).toEqual({
      failure: { error: "invalid_argument", field: "range" },
    });
    expect(parseDateRangeQuery(new URL(`https://internal/x?${inverted}`), { enforce90DayCap: false })).toEqual({
      failure: { error: "invalid_argument", field: "range" },
    });
  });

  it("rejects a range wider than 90 days when enforce90DayCap is true (Decision 4)", () => {
    expect(parseDateRangeQuery(new URL(`https://internal/x?${WIDE_RANGE}`), { enforce90DayCap: true })).toEqual({
      failure: { error: "invalid_argument", field: "range" },
    });
  });

  it("accepts a range wider than 90 days when enforce90DayCap is false", () => {
    expect(parseDateRangeQuery(new URL(`https://internal/x?${WIDE_RANGE}`), { enforce90DayCap: false })).toEqual({
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-06-01T00:00:00.000Z",
    });
  });

  it("accepts a range within 90 days", () => {
    expect(parseDateRangeQuery(new URL(`https://internal/x?${RANGE}`), { enforce90DayCap: true })).toEqual({
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
    });
  });
});

describe("GET /api/accounts/llm-usage/summary", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const res = await dispatch(server, { url: "/api/accounts/llm-usage/summary" });
    expect(res.status).toBe(401);
  });

  it("returns 400 when the range exceeds 90 days", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${WIDE_RANGE}&groupBy=day`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "range" });
  });

  it("returns 400 for a missing/invalid groupBy", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "groupBy" });

    const res2 = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=bogus`, headers: SESSION_COOKIE_HEADER });
    expect(res2.status).toBe(400);
  });

  it("calls GetLlmUsageSummary with the session's actingRole/tenantId and maps the result", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const rows = [{ groupKey: "2026-08-01", inputTokens: 10, outputTokens: 5, costUsd: 0.01, callCount: 1, errorCount: 0 }];
    const getLlmUsageSummary = { execute: vi.fn().mockResolvedValue(rows) };
    const deps = fakeDeps({ resolveSession, getLlmUsageSummary });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, headers: SESSION_COOKIE_HEADER });

    expect(getLlmUsageSummary.execute).toHaveBeenCalledWith({
      actingRole: "member",
      tenantId: "tenant-7",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      groupBy: "day",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ summary: rows });
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession();
    const getLlmUsageSummary = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "LlmUsage")) };
    const deps = fakeDeps({ resolveSession, getLlmUsageSummary });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("logs a structured console.error on a failed read", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    const failure = new Error("db down");
    const getLlmUsageSummary = { execute: vi.fn().mockRejectedValue(failure) };
    const deps = fakeDeps({ resolveSession, getLlmUsageSummary });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledWith("accounts: llm usage read failed", { tenantId: "tenant-9", actorUserId: "user-9", route: "llm-usage/summary", error: failure });
  });

  it("maps TenantUnusableError to 404 instead of 503 (code-review finding — a suspended/offboarding/not-found tenant is a distinct, expected condition, not a transient outage)", async () => {
    const resolveSession = fakeResolvedSession();
    const getLlmUsageSummary = { execute: vi.fn().mockRejectedValue(new TenantUnusableError("tenant-1", "suspended", "read llm usage summary")) };
    const deps = fakeDeps({ resolveSession, getLlmUsageSummary });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });
});

describe("GET /api/accounts/llm-usage/total-cost", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const res = await dispatch(server, { url: "/api/accounts/llm-usage/total-cost" });
    expect(res.status).toBe(401);
  });

  it("returns 400 for a missing from/to", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: "/api/accounts/llm-usage/total-cost", headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
  });

  it("returns 400 when the range exceeds 90 days (code-review finding: total-cost is unrate-limited only because it's a single bounded query — the bound must actually be enforced)", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/total-cost?${WIDE_RANGE}`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "range" });
  });

  it("calls GetLlmTotalCost with the session's actingRole/tenantId and maps the result", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const result = { totalCostUsd: 12.5, totalInputTokens: 100, totalOutputTokens: 50, callCount: 4 };
    const getLlmTotalCost = { execute: vi.fn().mockResolvedValue(result) };
    const deps = fakeDeps({ resolveSession, getLlmTotalCost });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/total-cost?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(getLlmTotalCost.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(result);
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession();
    const getLlmTotalCost = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "LlmUsage")) };
    const deps = fakeDeps({ resolveSession, getLlmTotalCost });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/total-cost?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
  });
});

describe("GET /api/accounts/llm-usage/entries", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const res = await dispatch(server, { url: "/api/accounts/llm-usage/entries" });
    expect(res.status).toBe(401);
  });

  it("returns 400 when the range exceeds 90 days", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${WIDE_RANGE}`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "range" });
  });

  it("returns 400 for an invalid callSite filter", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&callSite=bogus`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "callSite" });
  });

  it("returns 400 for an invalid status filter", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&status=bogus`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "status" });
  });

  it("returns 400 for a non-positive limit", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&limit=0`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
  });

  it("returns 400 for a partially-numeric limit instead of silently truncating it (code-review finding)", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&limit=50abc`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
  });

  it("maps UsageEntriesLimitExceededError from the port to 400 (Assumption A9 — limit > 50)", async () => {
    const resolveSession = fakeResolvedSession();
    const listLlmUsageEntries = { execute: vi.fn().mockRejectedValue(new UsageEntriesLimitExceededError(500)) };
    const deps = fakeDeps({ resolveSession, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&limit=500`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "limit" });
  });

  it("maps MalformedCursorError from the port to 400 instead of 503 (code-review finding)", async () => {
    const resolveSession = fakeResolvedSession();
    const listLlmUsageEntries = { execute: vi.fn().mockRejectedValue(new MalformedCursorError("garbage")) };
    const deps = fakeDeps({ resolveSession, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&cursor=garbage`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument", field: "cursor" });
  });

  it("defaults limit to 50 when omitted, and passes filters/cursor through", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const page = { entries: [], nextCursor: null };
    const listLlmUsageEntries = { execute: vi.fn().mockResolvedValue(page) };
    const deps = fakeDeps({ resolveSession, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&provider=bedrock&model=claude&callSite=layer1_prefix_fusion&status=error&cursor=abc`, headers: SESSION_COOKIE_HEADER });

    expect(listLlmUsageEntries.execute).toHaveBeenCalledWith({
      actingRole: "member",
      tenantId: "tenant-7",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      filters: { provider: "bedrock", model: "claude", callSite: "layer1_prefix_fusion", status: "error" },
      cursor: "abc",
      limit: 50,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ entries: [], nextCursor: null });
  });

  it("treats an empty provider/model query param as no filter, not a literal empty-string filter (code-review finding)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const page = { entries: [], nextCursor: null };
    const listLlmUsageEntries = { execute: vi.fn().mockResolvedValue(page) };
    const deps = fakeDeps({ resolveSession, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&provider=&model=`, headers: SESSION_COOKIE_HEADER });

    expect(listLlmUsageEntries.execute).toHaveBeenCalledWith(
      expect.objectContaining({ filters: expect.objectContaining({ provider: undefined, model: undefined }) }),
    );
    expect(res.status).toBe(200);
  });

  it("treats an empty callSite/status query param as no filter, not a rejected empty-string filter (code-review finding)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "member" });
    const page = { entries: [], nextCursor: null };
    const listLlmUsageEntries = { execute: vi.fn().mockResolvedValue(page) };
    const deps = fakeDeps({ resolveSession, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}&callSite=&status=`, headers: SESSION_COOKIE_HEADER });

    expect(listLlmUsageEntries.execute).toHaveBeenCalledWith(
      expect.objectContaining({ filters: expect.objectContaining({ callSite: undefined, status: undefined }) }),
    );
    expect(res.status).toBe(200);
  });

  it("maps ForbiddenError to 403", async () => {
    const resolveSession = fakeResolvedSession();
    const listLlmUsageEntries = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "LlmUsage")) };
    const deps = fakeDeps({ resolveSession, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
  });
});

describe("GET /api/accounts/llm-usage/entries/export.csv", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const res = await dispatch(server, { url: "/api/accounts/llm-usage/entries/export.csv" });
    expect(res.status).toBe(401);
  });

  it("returns 400 when the range exceeds 90 days, before any byte is written", async () => {
    const deps = fakeDeps({ resolveSession: fakeResolvedSession() });
    const { server } = createAccountsServer(deps);
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${WIDE_RANGE}`, headers: SESSION_COOKIE_HEADER });
    expect(res.status).toBe(400);
  });

  // plan-audit finding (minor, iteration 1): unlike the other three
  // /llm-usage/* routes (each has a "maps ForbiddenError to 403" test),
  // export.csv has no test for its authz-rejection branch
  // (isAuthorizedForLlmUsage, Assumption A4 point 1). Investigated and
  // deliberately NOT added: read,"LlmUsage" is granted unconditionally to
  // EVERY real Role value (authorization.ts's can("read","LlmUsage") sits
  // outside the role === "admin" branch entirely), so this is genuinely
  // unreachable dead code today, not just hard to trigger — no legitimate
  // session can produce a false there. Forcing it open requires mocking
  // assertCan/defineAbilityFor itself; attempted via vi.spyOn on the
  // authorization module's namespace import, but the spy did not intercept
  // the call inside llm-usage-handlers.ts's own import binding (still
  // observed the real, always-true result), so a test built that way would
  // silently test nothing while appearing to pass. Left uncovered rather
  // than shipping a test that doesn't prove what it claims — matches this
  // same file area's own documented precedent (WP2 summary) of choosing an
  // honest judgment call over a fabricated CASL-rejection test elsewhere in
  // this feature.

  it("streams a complete CSV (header, rows, footer) with a sanitized filename", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7" });
    async function* generator() {
      yield "timestamp,provider\n";
      yield "2026-08-01T00:00:00.000Z,bedrock\n";
      yield "# export complete,rows=1\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, exportLlmUsageCsv });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(res.headers?.["content-type"]).toBe("text/csv");
    // `to` (2026-08-08T00:00:00.000Z) is the EXCLUSIVE upper bound — the
    // filename's end date must be the last day actually included
    // (2026-08-07), not the exclusive boundary itself (code-review finding).
    expect(res.headers?.["content-disposition"]).toBe('attachment; filename="llm-usage-2026-08-01-2026-08-07.csv"');
    expect(res.body).toBe("timestamp,provider\n2026-08-01T00:00:00.000Z,bedrock\n# export complete,rows=1\n");
    expect(exportLlmUsageCsv.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      filters: { provider: undefined, model: undefined, callSite: undefined, status: undefined },
    });
  });

  it("keeps the filename's end date from rolling back before the start date for a zero-length range (from === to, code-review finding)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7" });
    async function* generator() {
      yield "timestamp,provider\n";
      yield "# export complete,rows=0\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, exportLlmUsageCsv });
    const { server } = createAccountsServer(deps);

    const zeroLengthRange = "from=2026-08-01T00%3A00%3A00.000Z&to=2026-08-01T00%3A00%3A00.000Z";
    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${zeroLengthRange}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(res.headers?.["content-disposition"]).toBe('attachment; filename="llm-usage-2026-08-01-2026-08-01.csv"');
  });

  it("returns 429 once LLM_USAGE_EXPORT_TENANT_LIMIT (capacity 5) is exhausted for a tenant — mirrors webhook-handlers.test.ts's exhaust-then-429 pattern", async () => {
    let now = 0;
    async function* generator() {
      yield "timestamp\n";
      yield "# export complete,rows=0\n";
    }
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-issue" });
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, exportLlmUsageCsv, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });
      expect(res.status).toBe(200);
    }

    const exhausted = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(exportLlmUsageCsv.execute).toHaveBeenCalledTimes(5);
  });

  it("mid-stream failure: ends the response with no footer row and logs a structured console.error, headers/status unaffected", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    async function* generator() {
      yield "timestamp\n";
      yield "2026-08-01T00:00:00.000Z\n";
      throw new Error("boom mid-page");
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, exportLlmUsageCsv });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(res.body).toBe("timestamp\n2026-08-01T00:00:00.000Z\n");
    expect(res.body).not.toContain("# export complete");
    expect(errorSpy).toHaveBeenCalledWith("accounts: llm usage export failed mid-stream", { tenantId: "tenant-9", actorUserId: "user-9", error: expect.any(Error) });
    // The mid-stream failure is already logged distinctly — the close
    // listener must not ALSO log the client-disconnect message for the same
    // failure (this file's own outcomeLogged guard).
    expect(errorSpy).not.toHaveBeenCalledWith("accounts: llm usage export client disconnected before completion", expect.anything());
  });

  it("client disconnect mid-export: stops pulling further pages instead of cursor-following to completion (code-review finding)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-9", userId: "user-9" });
    let resumeCount = 0;
    let resRef: FakeResponse | undefined;
    async function* generator() {
      resumeCount += 1;
      yield "timestamp\n";
      // Simulates the browser aborting the download right after the first
      // chunk is written — a real disconnect surfaces as `res.destroyed`
      // becoming true, never as a thrown error into this generator.
      resumeCount += 1;
      resRef!.destroy();
      yield "2026-08-01T00:00:00.000Z,bedrock\n";
      // If the handler incorrectly kept cursor-following after the
      // disconnect, the loop would resume the generator a third time to
      // fetch this "page" — proving the resource-exhaustion bug.
      resumeCount += 1;
      yield "# export complete,rows=1\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, exportLlmUsageCsv });
    const { server } = createAccountsServer(deps);

    const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
    const res = new FakeResponse();
    resRef = res;
    const closed = new Promise<void>((resolve) => res.on("close", resolve));
    listener(fakeReq({ url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER }), res as unknown as ServerResponse);
    await closed;

    // The generator was resumed exactly twice: once to produce the first
    // chunk, once to discover (via the disconnect it triggers) that no more
    // data should be pulled. It was never resumed a third time — no further
    // Postgres page fetch happened for the abandoned request.
    expect(resumeCount).toBe(2);
    expect(res.body).toBe("timestamp\n");
    expect(res.body).not.toContain("# export complete");
    expect(errorSpy).toHaveBeenCalledWith("accounts: llm usage export client disconnected before completion", { tenantId: "tenant-9", actorUserId: "user-9" });
  });

  it("a complete export never logs the client-disconnect message", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession();
    async function* generator() {
      yield "timestamp\n";
      yield "# export complete,rows=0\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, exportLlmUsageCsv });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });
    // Let the FakeResponse's own async "close" event (fired after "finish")
    // settle before asserting no disconnect log fired.
    await new Promise((resolve) => setImmediate(resolve));

    expect(errorSpy).not.toHaveBeenCalledWith("accounts: llm usage export client disconnected before completion", expect.anything());
  });
});

// spec-llm-usage-dashboard.md "Licensing" (plan-knowhow-conversion-phase-0-
// 1.md Phase 2) — the Tier 2 gate on all four routes above. One `disabled` /
// `warning` / thrown-`getStatus` case per route, mirroring the "maps
// ForbiddenError to 403"/"logs a structured console.error" style already
// used throughout this file.
describe("llm-usage license gate", () => {
  afterEach(() => vi.restoreAllMocks());

  const ROUTES: { name: string; url: string }[] = [
    { name: "llm-usage/summary", url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day` },
    { name: "llm-usage/total-cost", url: `/api/accounts/llm-usage/total-cost?${RANGE}` },
    { name: "llm-usage/entries", url: `/api/accounts/llm-usage/entries?${RANGE}` },
  ];

  it.each(ROUTES)("$name: returns 402 license_invalid without calling the use case when the license is disabled", async ({ url }) => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-disabled" });
    const licenseStatusProvider = {
      getStatus: vi.fn().mockResolvedValue({ state: "disabled", reason: "trial_expired", notValidSince: new Date("2026-07-01T00:00:00.000Z") }),
    };
    const getLlmUsageSummary = vi.fn();
    const getLlmTotalCost = vi.fn();
    const listLlmUsageEntries = vi.fn();
    const deps = fakeDeps({
      resolveSession,
      licenseStatusProvider,
      getLlmUsageSummary: { execute: getLlmUsageSummary },
      getLlmTotalCost: { execute: getLlmTotalCost },
      listLlmUsageEntries: { execute: listLlmUsageEntries },
    });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(402);
    expect(JSON.parse(res.body)).toEqual({ error: "license_invalid", reason: "trial_expired" });
    expect(licenseStatusProvider.getStatus).toHaveBeenCalledWith("tenant-disabled");
    expect(getLlmUsageSummary).not.toHaveBeenCalled();
    expect(getLlmTotalCost).not.toHaveBeenCalled();
    expect(listLlmUsageEntries).not.toHaveBeenCalled();
  });

  it.each(ROUTES)("$name: returns 402 license_invalid and logs a distinct console.error when getStatus throws, without calling the use case", async ({ name, url }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-broken" });
    const backendFailure = new Error("licensing backend unreachable");
    const licenseStatusProvider = { getStatus: vi.fn().mockRejectedValue(backendFailure) };
    const getLlmUsageSummary = vi.fn();
    const getLlmTotalCost = vi.fn();
    const listLlmUsageEntries = vi.fn();
    const deps = fakeDeps({
      resolveSession,
      licenseStatusProvider,
      getLlmUsageSummary: { execute: getLlmUsageSummary },
      getLlmTotalCost: { execute: getLlmTotalCost },
      listLlmUsageEntries: { execute: listLlmUsageEntries },
    });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(402);
    expect(JSON.parse(res.body)).toEqual({ error: "license_invalid", reason: "license_check_failed" });
    expect(errorSpy).toHaveBeenCalledWith(
      "accounts: licenseStatusProvider.getStatus threw; refusing llm-usage request",
      expect.objectContaining({ tenantId: "tenant-broken", route: "llm-usage", error: backendFailure }),
    );
    expect(getLlmUsageSummary).not.toHaveBeenCalled();
    expect(getLlmTotalCost).not.toHaveBeenCalled();
    expect(listLlmUsageEntries).not.toHaveBeenCalled();
  });

  it("GET .../summary: attaches license_warning to the 200 body when the license is in warning state", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-warn" });
    const disablesAt = new Date("2026-09-30T00:00:00.000Z");
    const licenseStatusProvider = {
      getStatus: vi.fn().mockResolvedValue({ state: "warning", reason: "trial_expired", notValidSince: new Date("2026-08-31T00:00:00.000Z"), disablesAt }),
    };
    const rows = [{ groupKey: "2026-08-01", inputTokens: 1, outputTokens: 1, costUsd: 0, callCount: 1, errorCount: 0 }];
    const getLlmUsageSummary = { execute: vi.fn().mockResolvedValue(rows) };
    const deps = fakeDeps({ resolveSession, licenseStatusProvider, getLlmUsageSummary });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ summary: rows, license_warning: { reason: "trial_expired", disablesAt: disablesAt.toISOString() } });
  });

  it("GET .../total-cost: attaches license_warning to the 200 body when the license is in warning state", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-warn" });
    const disablesAt = new Date("2026-09-30T00:00:00.000Z");
    const licenseStatusProvider = {
      getStatus: vi.fn().mockResolvedValue({ state: "warning", reason: "subscription_lapsed", notValidSince: new Date("2026-08-31T00:00:00.000Z"), disablesAt }),
    };
    const result = { totalCostUsd: 1, totalInputTokens: 1, totalOutputTokens: 1, callCount: 1 };
    const getLlmTotalCost = { execute: vi.fn().mockResolvedValue(result) };
    const deps = fakeDeps({ resolveSession, licenseStatusProvider, getLlmTotalCost });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/total-cost?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ...result, license_warning: { reason: "subscription_lapsed", disablesAt: disablesAt.toISOString() } });
  });

  it("GET .../entries: attaches license_warning to the 200 body when the license is in warning state", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-warn" });
    const disablesAt = new Date("2026-09-30T00:00:00.000Z");
    const licenseStatusProvider = {
      getStatus: vi.fn().mockResolvedValue({ state: "warning", reason: "not_installed", notValidSince: new Date("2026-08-31T00:00:00.000Z"), disablesAt }),
    };
    const page = { entries: [], nextCursor: null };
    const listLlmUsageEntries = { execute: vi.fn().mockResolvedValue(page) };
    const deps = fakeDeps({ resolveSession, licenseStatusProvider, listLlmUsageEntries });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ...page, license_warning: { reason: "not_installed", disablesAt: disablesAt.toISOString() } });
  });

  it("GET .../entries/export.csv: returns 402 license_invalid without calling the use case when the license is disabled", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-disabled" });
    const licenseStatusProvider = {
      getStatus: vi.fn().mockResolvedValue({ state: "disabled", reason: "revoked", notValidSince: new Date("2026-07-01T00:00:00.000Z") }),
    };
    const exportLlmUsageCsv = vi.fn();
    const deps = fakeDeps({ resolveSession, licenseStatusProvider, exportLlmUsageCsv: { execute: exportLlmUsageCsv } });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(402);
    expect(JSON.parse(res.body)).toEqual({ error: "license_invalid", reason: "revoked" });
    expect(exportLlmUsageCsv).not.toHaveBeenCalled();
  });

  it("GET .../entries/export.csv: returns 402 license_invalid and logs a distinct console.error when getStatus throws, without calling the use case", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-broken" });
    const backendFailure = new Error("licensing backend unreachable");
    const licenseStatusProvider = { getStatus: vi.fn().mockRejectedValue(backendFailure) };
    const exportLlmUsageCsv = vi.fn();
    const deps = fakeDeps({ resolveSession, licenseStatusProvider, exportLlmUsageCsv: { execute: exportLlmUsageCsv } });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(402);
    expect(JSON.parse(res.body)).toEqual({ error: "license_invalid", reason: "license_check_failed" });
    expect(errorSpy).toHaveBeenCalledWith(
      "accounts: licenseStatusProvider.getStatus threw; refusing llm-usage request",
      expect.objectContaining({ tenantId: "tenant-broken", route: "llm-usage/entries/export.csv", error: backendFailure }),
    );
    expect(exportLlmUsageCsv).not.toHaveBeenCalled();
  });

  it("GET .../entries/export.csv: sets X-License-Warning instead of a body field when the license is in warning state (its body streams CSV, not JSON)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-warn" });
    const licenseStatusProvider = {
      getStatus: vi.fn().mockResolvedValue({ state: "warning", reason: "suspended", notValidSince: new Date("2026-08-31T00:00:00.000Z"), disablesAt: new Date("2026-09-30T00:00:00.000Z") }),
    };
    async function* generator() {
      yield "timestamp\n";
      yield "# export complete,rows=0\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const deps = fakeDeps({ resolveSession, licenseStatusProvider, exportLlmUsageCsv });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: `/api/accounts/llm-usage/entries/export.csv?${RANGE}`, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(res.headers?.["x-license-warning"]).toBe("suspended");
  });
});

describe("escapeContentDispositionFilename", () => {
  it("leaves a plain date-based filename untouched", () => {
    expect(escapeContentDispositionFilename("llm-usage-2026-08-01-2026-08-07.csv")).toBe("llm-usage-2026-08-01-2026-08-07.csv");
  });

  it("strips every embedded double quote, not just the first (code-review finding, typescript:S7781 — the previous `.replace(/\"/g, ...)` was flagged in favor of `.replaceAll()`)", () => {
    expect(escapeContentDispositionFilename('a"b"c"d')).toBe("abcd");
  });
});

describe("writeAndAwaitDrain", () => {
  function fakeServerResponse(writeReturns: boolean): ServerResponse & EventEmitter {
    return Object.assign(new EventEmitter(), { write: vi.fn().mockReturnValue(writeReturns) }) as unknown as ServerResponse & EventEmitter;
  }

  it("resolves immediately when write() reports the socket buffer isn't full", async () => {
    const res = fakeServerResponse(true);

    await expect(writeAndAwaitDrain(res, "chunk")).resolves.toBeUndefined();

    expect(res.write).toHaveBeenCalledWith("chunk");
  });

  it("waits for 'drain' before resolving when write() reports the buffer is full (code-review finding — backpressure)", async () => {
    const res = fakeServerResponse(false);
    let resolved = false;
    const promise = writeAndAwaitDrain(res, "chunk").then(() => {
      resolved = true;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);

    res.emit("drain");
    await promise;

    expect(resolved).toBe(true);
  });

  it("resolves on 'close' instead of hanging forever if the client disconnects while backpressured", async () => {
    const res = fakeServerResponse(false);

    const promise = writeAndAwaitDrain(res, "chunk");
    res.emit("close");

    await expect(promise).resolves.toBeUndefined();
  });
});
