// docs/specs/spec-llm-usage-dashboard.md Decision 1-4's transport
// integration tests for `GET /api/accounts/llm-usage/{summary,total-cost,
// entries,entries/export.csv}` — mirrors connector-health-handlers.
// integration.test.ts's own shape exactly (real `node:http` socket via
// `server.listen(0, "127.0.0.1")`, real `fetch()` round trips,
// `afterEach(close)`). Every use case in `AccountsServerDeps` stays FAKED
// throughout (rule-testing rule 7); what THIS file proves that
// llm-usage-handlers.test.ts's fake-dispatch harness structurally cannot:
// the rate-limiter's real 429 over the wire, a real multi-page CSV stream to
// completion, and — the one scenario that genuinely needs a real socket —
// a client that destroys its own connection mid-download.
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { ListUsageEntries, type UsageEntryPage, type UsageQuery } from "@knowhow/llm-usage";

import { ListLlmUsageEntries } from "../../app/list-llm-usage-entries.js";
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

async function startServer(deps: AccountsServerDeps) {
  const { server, close } = createAccountsServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  return { baseURL, close };
}

function fakeResolvedSession(overrides: { userId?: string; tenantId?: string; role?: "admin" | "member" } = {}) {
  return {
    execute: vi.fn(async () => ({
      ok: true as const,
      userId: overrides.userId ?? "user-1",
      tenantId: overrides.tenantId ?? "tenant-1",
      role: overrides.role ?? "admin",
      sessionId: "session-1",
    })),
  };
}

const RANGE = "from=2026-08-01T00%3A00%3A00.000Z&to=2026-08-08T00%3A00%3A00.000Z";
const COOKIE = { cookie: "knowhow_session=tok" };

describe("GET /api/accounts/llm-usage/summary — transport integration", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/llm-usage/summary", server.baseURL));

    expect(response.status).toBe(401);
  });

  it("returns 200 with the mapped summary over a real socket", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1" });
    const rows = [{ groupKey: "2026-08-01", inputTokens: 10, outputTokens: 5, costUsd: 0.02, callCount: 2, errorCount: 0 }];
    const getLlmUsageSummary = { execute: vi.fn(async () => rows) };
    const server = await startServer(buildDeps({ resolveSession, getLlmUsageSummary }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ summary: rows });
  });

  // plan-audit finding (blocking, iteration 1): the plan's own WP2 Unit
  // acceptance criterion requires "all four routes return correct data/
  // status codes for both admin and member sessions," but no integration
  // test in this file previously passed role:"member" to any route — every
  // test relied on fakeResolvedSession's default "admin". read,"LlmUsage"
  // is unconditional for both roles (authorization.ts), so this proves that
  // grant is actually wired through the real HTTP dispatch, not just
  // asserted at the CASL-table level (authorization.test.ts).
  it("returns 200 with the mapped summary over a real socket for a member-role session", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "member" });
    const rows = [{ groupKey: "2026-08-01", inputTokens: 10, outputTokens: 5, costUsd: 0.02, callCount: 2, errorCount: 0 }];
    const getLlmUsageSummary = { execute: vi.fn(async () => rows) };
    const server = await startServer(buildDeps({ resolveSession, getLlmUsageSummary }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/summary?${RANGE}&groupBy=day`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ summary: rows });
  });
});

describe("GET /api/accounts/llm-usage/total-cost — transport integration", () => {
  // plan-audit finding (blocking, iteration 1): this route had NO
  // integration describe block at all — zero real-socket coverage, despite
  // /summary, /entries, and /entries/export.csv each having one. Mirrors
  // the /summary block's shape exactly.
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 401 over a real socket when no session cookie is present", async () => {
    const server = await startServer(buildDeps());
    close = server.close;

    const response = await fetch(new URL("/api/accounts/llm-usage/total-cost", server.baseURL));

    expect(response.status).toBe(401);
  });

  it("returns 400 over a real socket when the range exceeds 90 days (total-cost is capped like every other date-range route — code-review finding, see llm-usage-handlers.ts's own header comment)", async () => {
    const resolveSession = fakeResolvedSession();
    const server = await startServer(buildDeps({ resolveSession }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/llm-usage/total-cost?from=2026-01-01T00:00:00.000Z&to=2026-06-01T00:00:00.000Z", server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument", field: "range" });
  });

  it("returns 200 with the mapped total cost over a real socket for an admin session", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1" });
    const result = { totalCostUsd: 12.5, totalInputTokens: 1000, totalOutputTokens: 500, callCount: 42 };
    const getLlmTotalCost = { execute: vi.fn(async () => result) };
    const server = await startServer(buildDeps({ resolveSession, getLlmTotalCost }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/total-cost?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
  });

  it("returns 200 with the mapped total cost over a real socket for a member-role session", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "member" });
    const result = { totalCostUsd: 12.5, totalInputTokens: 1000, totalOutputTokens: 500, callCount: 42 };
    const getLlmTotalCost = { execute: vi.fn(async () => result) };
    const server = await startServer(buildDeps({ resolveSession, getLlmTotalCost }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/total-cost?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
  });
});

describe("GET /api/accounts/llm-usage/entries — transport integration", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("returns 400 over a real socket when limit exceeds 50 (Assumption A9) — through the REAL ListLlmUsageEntries/ListUsageEntries wrappers, only UsageQuery faked at the port", async () => {
    const resolveSession = fakeResolvedSession();
    const fakeTenantResolver: TenantResolver = { resolve: vi.fn(async (): Promise<TenantResolution> => ({ ok: true, dbTarget: null })) };
    const fakeUsageQuery: UsageQuery = {
      summarize: vi.fn(),
      totalCost: vi.fn(),
      listEntries: vi.fn(async (): Promise<UsageEntryPage> => ({ entries: [], nextCursor: null })),
    };
    // The real llm-usage/app use case (WP1) — its own `limit >
    // MAX_USAGE_ENTRIES_LIMIT` rejection is what this test proves is wired
    // all the way through to a 400 over the wire, not re-tested here (WP1's
    // own unit/integration tests already cover the check itself).
    const listUsageEntries = new ListUsageEntries(fakeTenantResolver, fakeUsageQuery);
    // The real accounts/app wrapper (WP2) — no re-implementation of the
    // limit check, only CASL + delegation (Decision 2).
    const listLlmUsageEntries = new ListLlmUsageEntries({ listUsageEntries });
    const server = await startServer(buildDeps({ resolveSession, listLlmUsageEntries }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries?${RANGE}&limit=60`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument", field: "limit" });
    expect(fakeUsageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("returns 400 over a real socket when the range exceeds 90 days", async () => {
    const resolveSession = fakeResolvedSession();
    const server = await startServer(buildDeps({ resolveSession }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/llm-usage/entries?from=2026-01-01T00:00:00.000Z&to=2026-06-01T00:00:00.000Z", server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_argument", field: "range" });
  });

  it("returns 200 with cursor-paginated entries over a real socket", async () => {
    const resolveSession = fakeResolvedSession();
    const page = { entries: [], nextCursor: "next-1" };
    const listLlmUsageEntries = { execute: vi.fn(async () => page) };
    const server = await startServer(buildDeps({ resolveSession, listLlmUsageEntries }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ entries: [], nextCursor: "next-1" });
  });

  it("returns 200 with cursor-paginated entries over a real socket for a member-role session", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const page = { entries: [], nextCursor: "next-1" };
    const listLlmUsageEntries = { execute: vi.fn(async () => page) };
    const server = await startServer(buildDeps({ resolveSession, listLlmUsageEntries }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ entries: [], nextCursor: "next-1" });
  });
});

describe("GET /api/accounts/llm-usage/entries/export.csv — transport integration", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("streams a complete, correctly-ordered multi-page CSV with a trailing footer row over a real socket", async () => {
    const resolveSession = fakeResolvedSession();
    const pages = [
      { entries: [{ id: "e1" }, { id: "e2" }], nextCursor: "cursor-1" },
      { entries: [{ id: "e3" }], nextCursor: null },
    ];
    async function* generator() {
      yield "timestamp,provider\n";
      for (const page of pages) {
        for (const e of page.entries) {
          yield `2026-08-01T00:00:00.000Z,${e.id}\n`;
        }
      }
      yield "# export complete,rows=3\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const server = await startServer(buildDeps({ resolveSession, exportLlmUsageCsv }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv");
    // `to` is the EXCLUSIVE upper bound (2026-08-08T00:00Z), so the last included day -- and the filename end date -- is 08-07.
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="llm-usage-2026-08-01-2026-08-07.csv"');
    expect(body).toBe("timestamp,provider\n2026-08-01T00:00:00.000Z,e1\n2026-08-01T00:00:00.000Z,e2\n2026-08-01T00:00:00.000Z,e3\n# export complete,rows=3\n");
  });

  it("streams a complete CSV over a real socket for a member-role session", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    async function* generator() {
      yield "timestamp,provider\n";
      yield "2026-08-01T00:00:00.000Z,e1\n";
      yield "# export complete,rows=1\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const server = await startServer(buildDeps({ resolveSession, exportLlmUsageCsv }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toBe("timestamp,provider\n2026-08-01T00:00:00.000Z,e1\n# export complete,rows=1\n");
  });

  it("returns 429 once LLM_USAGE_EXPORT_TENANT_LIMIT (capacity 5) is exhausted for a tenant, through the real HTTP server", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-export" });
    async function* generator() {
      yield "timestamp\n";
      yield "# export complete,rows=0\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const server = await startServer(buildDeps({ resolveSession, exportLlmUsageCsv, now: () => now }));
    close = server.close;

    for (let i = 0; i < 5; i++) {
      const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });
      expect(response.status).toBe(200);
      await response.text();
    }

    const exhausted = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(exhausted.status).toBe(429);
    expect(await exhausted.json()).toEqual({ error: "rate_limited" });
    expect(exportLlmUsageCsv.execute).toHaveBeenCalledTimes(5);
  });

  it("mid-stream failure over a real socket: response ends with no footer row and logs a structured console.error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-fail", userId: "user-fail" });
    async function* generator() {
      yield "timestamp\n";
      yield "2026-08-01T00:00:00.000Z,e1\n";
      throw new Error("boom mid-page");
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const server = await startServer(buildDeps({ resolveSession, exportLlmUsageCsv }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toBe("timestamp\n2026-08-01T00:00:00.000Z,e1\n");
    expect(body).not.toContain("# export complete");
    expect(errorSpy).toHaveBeenCalledWith("accounts: llm usage export failed mid-stream", { tenantId: "tenant-fail", actorUserId: "user-fail", error: expect.any(Error) });
    errorSpy.mockRestore();
  });

  it("logs a client-disconnect message (not the mid-stream-failure message) when the client destroys its own connection before the footer is written", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let disconnectLogged!: () => void;
    const disconnectLoggedPromise = new Promise<void>((resolve) => {
      disconnectLogged = resolve;
    });
    errorSpy.mockImplementation((message: unknown) => {
      if (message === "accounts: llm usage export client disconnected before completion") {
        disconnectLogged();
      }
    });

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    async function* generator() {
      yield "timestamp\n";
      yield "2026-08-01T00:00:00.000Z,e1\n";
      // Deterministic synchronization (rule-testing rule 6 — no sleep-based
      // waits): pauses here until the test has destroyed the client socket,
      // so the disconnect is guaranteed to happen before the footer would
      // ever be written, never a timing race.
      await gate;
      yield "# export complete,rows=1\n";
    }
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-disconnect", userId: "user-disconnect" });
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const server = await startServer(buildDeps({ resolveSession, exportLlmUsageCsv }));
    close = server.close;

    // A raw `net.Socket`, not `fetch`/`http.request` — Node's fetch (undici)
    // pools/reuses keep-alive connections under the hood, so cancelling a
    // fetch reader does not reliably tear down the underlying TCP socket in
    // time for this test to observe a real disconnect. Writing the HTTP
    // request by hand over a socket we control directly guarantees a
    // genuine TCP-level teardown when we call `socket.destroy()`.
    const port = Number(server.baseURL.port);
    const socket = net.createConnection({ host: server.baseURL.hostname, port });
    const firstBodyByteReceived = new Promise<void>((resolve) => {
      let received = "";
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes("timestamp")) {
          resolve();
        }
      });
    });
    socket.write(
      `GET /api/accounts/llm-usage/entries/export.csv?${RANGE} HTTP/1.1\r\n` + `Host: ${server.baseURL.hostname}:${port}\r\n` + `Cookie: knowhow_session=tok\r\n` + `Connection: close\r\n\r\n`,
    );
    await firstBodyByteReceived;

    // Destroy the CLIENT's own socket — the server observes this as a
    // premature `close` on its response object (Assumption A4 point 4). The
    // generator stays paused at `await gate` throughout — deliberately NOT
    // released yet: the server's socket-teardown detection is an IO-poll-
    // cycle event, slower than a microtask, so releasing the gate first
    // would let the generator's own (gated but otherwise synchronous)
    // completion race ahead of — and silently win against — the close
    // event, which is exactly the bug this ordering avoids.
    socket.destroy();

    await disconnectLoggedPromise;
    releaseGate(); // let the paused generator finish so nothing is left hanging

    expect(errorSpy).toHaveBeenCalledWith("accounts: llm usage export client disconnected before completion", { tenantId: "tenant-disconnect", actorUserId: "user-disconnect" });
    expect(errorSpy).not.toHaveBeenCalledWith("accounts: llm usage export failed mid-stream", expect.anything());
    errorSpy.mockRestore();
  });
});

// spec-llm-usage-dashboard.md "Licensing" (plan-knowhow-conversion-phase-0-
// 1.md Phase 2) — one real-socket case per license state against all four
// routes. `valid` is already exercised over the real socket by every 200
// test above (`buildDeps`'s own default `licenseStatusProvider`) — proving
// it again here would duplicate business logic already covered
// (rule-testing rule 7's own "few and targeted" guidance), so this block
// covers only `warning`/`disabled`/a thrown `getStatus` — the three states
// llm-usage-handlers.test.ts's unit suite proves in full detail and this
// file proves are wired correctly over a real transport.
describe("llm-usage license gate — transport integration", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const JSON_ROUTES: { name: string; path: string }[] = [
    { name: "summary", path: `/api/accounts/llm-usage/summary?${RANGE}&groupBy=day` },
    { name: "total-cost", path: `/api/accounts/llm-usage/total-cost?${RANGE}` },
    { name: "entries", path: `/api/accounts/llm-usage/entries?${RANGE}` },
  ];

  it.each(JSON_ROUTES)("$name: returns 402 license_invalid over a real socket when the license is disabled", async ({ path }) => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-disabled" });
    const licenseStatusProvider = {
      getStatus: async () => ({ state: "disabled" as const, reason: "revoked" as const, notValidSince: new Date("2026-07-01T00:00:00.000Z") }),
    };
    const server = await startServer(buildDeps({ resolveSession, licenseStatusProvider }));
    close = server.close;

    const response = await fetch(new URL(path, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: "license_invalid", reason: "revoked" });
  });

  it.each(JSON_ROUTES)("$name: returns 402 license_invalid over a real socket and logs a distinct console.error when getStatus throws", async ({ path }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-broken" });
    const licenseStatusProvider = {
      getStatus: async () => {
        throw new Error("licensing backend unreachable");
      },
    };
    const server = await startServer(buildDeps({ resolveSession, licenseStatusProvider }));
    close = server.close;

    const response = await fetch(new URL(path, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: "license_invalid", reason: "license_check_failed" });
    expect(errorSpy).toHaveBeenCalledWith(
      "accounts: licenseStatusProvider.getStatus threw; refusing llm-usage request",
      expect.objectContaining({ tenantId: "tenant-broken" }),
    );
    errorSpy.mockRestore();
  });

  it.each(JSON_ROUTES)("$name: attaches license_warning to the 200 body over a real socket when the license is in warning state", async ({ path }) => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-warn" });
    const disablesAt = new Date("2026-09-30T00:00:00.000Z");
    const licenseStatusProvider = {
      getStatus: async () => ({ state: "warning" as const, reason: "trial_expired" as const, notValidSince: new Date("2026-08-31T00:00:00.000Z"), disablesAt }),
    };
    // Only one of these three is actually reached per parameterized `path`
    // — all three are provided so the same fixture works for every route.
    const getLlmUsageSummary = { execute: vi.fn(async () => []) };
    const getLlmTotalCost = { execute: vi.fn(async () => ({ totalCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, callCount: 0 })) };
    const listLlmUsageEntries = { execute: vi.fn(async () => ({ entries: [], nextCursor: null })) };
    const server = await startServer(buildDeps({ resolveSession, licenseStatusProvider, getLlmUsageSummary, getLlmTotalCost, listLlmUsageEntries }));
    close = server.close;

    const response = await fetch(new URL(path, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { license_warning?: unknown };
    expect(body.license_warning).toEqual({ reason: "trial_expired", disablesAt: disablesAt.toISOString() });
  });

  it("entries/export.csv: returns 402 license_invalid over a real socket when the license is disabled, without streaming any CSV bytes", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-disabled" });
    const licenseStatusProvider = {
      getStatus: async () => ({ state: "disabled" as const, reason: "revoked" as const, notValidSince: new Date("2026-07-01T00:00:00.000Z") }),
    };
    const server = await startServer(buildDeps({ resolveSession, licenseStatusProvider }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(402);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ error: "license_invalid", reason: "revoked" });
  });

  it("entries/export.csv: returns 402 license_invalid over a real socket and logs a distinct console.error when getStatus throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-broken" });
    const licenseStatusProvider = {
      getStatus: async () => {
        throw new Error("licensing backend unreachable");
      },
    };
    const server = await startServer(buildDeps({ resolveSession, licenseStatusProvider }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: "license_invalid", reason: "license_check_failed" });
    expect(errorSpy).toHaveBeenCalledWith(
      "accounts: licenseStatusProvider.getStatus threw; refusing llm-usage request",
      expect.objectContaining({ tenantId: "tenant-broken", route: "llm-usage/entries/export.csv" }),
    );
    errorSpy.mockRestore();
  });

  it("entries/export.csv: sets X-License-Warning over a real socket when the license is in warning state", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-warn" });
    async function* generator() {
      yield "timestamp\n";
      yield "# export complete,rows=0\n";
    }
    const exportLlmUsageCsv = { execute: vi.fn(generator) };
    const licenseStatusProvider = {
      getStatus: async () => ({
        state: "warning" as const,
        reason: "suspended" as const,
        notValidSince: new Date("2026-08-31T00:00:00.000Z"),
        disablesAt: new Date("2026-09-30T00:00:00.000Z"),
      }),
    };
    const server = await startServer(buildDeps({ resolveSession, licenseStatusProvider, exportLlmUsageCsv }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/llm-usage/entries/export.csv?${RANGE}`, server.baseURL), { headers: COOKIE });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-license-warning")).toBe("suspended");
  });
});
