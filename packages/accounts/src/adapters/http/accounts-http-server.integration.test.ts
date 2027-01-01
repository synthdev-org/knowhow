// The ONE integration test accounts/adapters/http owns (rule-testing rule 7
// — "one per adapter ... do not re-test business logic here"), mirroring
// wiki-http-server.integration.test.ts's own shape exactly (WP6's brief:
// "mirror wiki-http-server.integration.test.ts"): a real `node:http` socket
// (`createAccountsServer` bound via `server.listen(0, "127.0.0.1")`), real
// `fetch()` round trips, `afterEach(close)`. Runs under
// vitest.integration.config.ts even though it needs no database — every
// use case in `AccountsServerDeps` stays FAKED throughout, same as every
// other `*.test.ts` in this directory; the thing this file proves that a
// direct-dispatch unit test (accounts-http-server.test.ts,
// auth-handlers.test.ts, member-handlers.test.ts) structurally cannot is
// TRANSPORT wiring over a real socket: middleware ordering across two real
// requests, a cookie minted on one real response being honored on a
// following real request, the register-disabled-vs-unknown-route
// indistinguishability as observed over the wire, a body that is actually
// oversized in flight (not just handed to `readBoundedJsonBody` directly),
// and that `close()` really releases the listening socket. Do NOT re-test
// business logic here — `accounts/app`'s own use-case unit tests and
// `accounts/adapters/postgres`'s own integration suite already cover that.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createAccountsServer,
  MAX_BODY_BYTES,
  type AccountsRateLimiters,
  type AccountsServerDeps,
  type RateLimiter,
} from "./accounts-http-server.js";

/** A stub satisfying `Pick<UseCase, "execute">` that throws if ever called —
 * mirrors accounts-http-server.test.ts's own `unexercisedUseCase`, so a test
 * that forgets to override the one use case its route actually calls fails
 * loudly instead of silently returning `undefined`. */
function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

function permissiveRateLimiter(): RateLimiter {
  return { tryConsume: () => true };
}

/** Every bucket open by default — individual tests narrow exactly the one
 * bucket they're proving starves the request, leaving the rest permissive
 * so an unrelated bucket never accidentally causes a 429. */
function defaultRateLimiters(): Required<AccountsRateLimiters> {
  return {
    authIp: permissiveRateLimiter(),
    auditTenant: permissiveRateLimiter(),
    auditExportTenant: permissiveRateLimiter(),
    auditReadTenant: permissiveRateLimiter(),
    auditSiemDeleteTenant: permissiveRateLimiter(),
    authEmail: permissiveRateLimiter(),
    inviteTenant: permissiveRateLimiter(),
    joinIp: permissiveRateLimiter(),
    apiKeyIssueTenant: permissiveRateLimiter(),
    webhookTokenIssueTenant: permissiveRateLimiter(),
    agentKeyIssueTenant: permissiveRateLimiter(),
    connectorActionTenant: permissiveRateLimiter(),
    llmUsageExportTenant: permissiveRateLimiter(),
    ssoConfigTenant: permissiveRateLimiter(),
    loginMethodIp: permissiveRateLimiter(),
    loginMethodEmail: permissiveRateLimiter(),
    projectDiscovery: permissiveRateLimiter(),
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
    rateLimiters: defaultRateLimiters(),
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

/** Pulls the `name=value` pair (dropping every attribute) out of a real
 * response's `set-cookie` header, so a later real request can hand it back
 * on its own `Cookie` header — exactly what a browser does, done by hand
 * since `fetch()` has no cookie jar of its own. */
function extractCookiePair(response: Response, name: string): string | undefined {
  const raw = response.headers.get("set-cookie");
  if (!raw) {
    return undefined;
  }
  const pair = raw.split(";")[0]?.trim();
  return pair?.startsWith(`${name}=`) ? pair : undefined;
}

// The double-submit pair POST /register now requires (any matching cookie/header value).
const CSRF_HEADERS = { cookie: "knowhow_csrf=t", "x-csrf-token": "t" };

const REGISTER_BODY = { companyKey: "acme", companyName: "Acme", adminEmail: "admin@acme.com", adminPassword: "correct-horse-battery" };

describe("createAccountsServer — transport integration", () => {
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  describe("middleware ordering", () => {
    it("POST /login answers 403 csrf without ever consulting the rate limiter, when both the CSRF check and the IP bucket would fail", async () => {
      // §3's own handler ordering for /login (auth-handlers.ts's
      // handleLogin: CSRF checked first, "per this route's Handler
      // specifications order in the plan") — a starved IP bucket must never
      // be reached, let alone surface as the response, once CSRF already
      // failed.
      const authIp = { tryConsume: vi.fn(() => false) };
      const server = await startServer(buildDeps({ rateLimiters: { ...defaultRateLimiters(), authIp } }));
      close = server.close;

      const response = await fetch(new URL("/api/accounts/login", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "admin@acme.com", password: "x" }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "csrf" });
      expect(authIp.tryConsume).not.toHaveBeenCalled();
    });

    it("POST /register answers 429 without ever calling RegisterAccount, when the IP bucket is exhausted", async () => {
      const registerAccount = { execute: vi.fn(async () => ({ tenantId: "tenant-1", userId: "user-1" })) };
      const authIp = { tryConsume: () => false };
      const server = await startServer(buildDeps({ registerAccount, rateLimiters: { ...defaultRateLimiters(), authIp } }));
      close = server.close;

      const response = await fetch(new URL("/api/accounts/register", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", ...CSRF_HEADERS },
        body: JSON.stringify(REGISTER_BODY),
      });

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: "rate_limited" });
      expect(registerAccount.execute).not.toHaveBeenCalled();
    });

    it("GET /api/accounts/members answers 401 without ever calling ListMembers, when no session cookie is present", async () => {
      const listMembers = { execute: vi.fn(async () => []) };
      const server = await startServer(buildDeps({ listMembers }));
      close = server.close;

      const response = await fetch(new URL("/api/accounts/members", server.baseURL));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthenticated" });
      expect(listMembers.execute).not.toHaveBeenCalled();
    });

    it("POST /api/accounts/members/invite answers 401 without ever consulting the per-tenant rate limiter, when no session cookie is present", async () => {
      // member-handlers.ts's handleInviteMember resolves the session BEFORE
      // consulting inviteTenant (the bucket key is `tenant:<sessionTenantId>`
      // — it structurally cannot run first). A starved bucket must never be
      // the reason this request fails.
      const inviteTenant = { tryConsume: vi.fn(() => false) };
      const inviteMember = { execute: vi.fn(async () => ({ invitationId: "inv-1" })) };
      const server = await startServer(buildDeps({ inviteMember, rateLimiters: { ...defaultRateLimiters(), inviteTenant } }));
      close = server.close;

      const response = await fetch(new URL("/api/accounts/members/invite", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "new@acme.com", role: "member" }),
      });

      expect(response.status).toBe(401);
      expect(inviteTenant.tryConsume).not.toHaveBeenCalled();
      expect(inviteMember.execute).not.toHaveBeenCalled();
    });
  });

  describe("cookie set on one real request, read on a following real request", () => {
    it("a session cookie minted by POST /login is accepted by a later, separate GET /session request", async () => {
      const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token-abc", session: {} }) };
      const resolveSession = {
        execute: vi.fn(async ({ token }: { token: string }) =>
          token === "sess-token-abc"
            ? { ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" }
            : { ok: false as const, reason: "unauthenticated" as const },
        ),
      };
      const server = await startServer(buildDeps({ login, resolveSession }));
      close = server.close;

      // GET /csrf first — /login requires the double-submit pair, and this
      // is itself a real request whose own Set-Cookie is read back on the
      // very next one.
      const csrfResponse = await fetch(new URL("/api/accounts/csrf", server.baseURL));
      expect(csrfResponse.status).toBe(200);
      const csrfBody = (await csrfResponse.json()) as { csrfToken: string };
      const csrfCookie = extractCookiePair(csrfResponse, "knowhow_csrf");
      expect(csrfCookie).toBeDefined();

      const loginResponse = await fetch(new URL("/api/accounts/login", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", cookie: csrfCookie!, "x-csrf-token": csrfBody.csrfToken },
        body: JSON.stringify({ email: "admin@acme.com", password: "correct-horse-battery" }),
      });
      expect(loginResponse.status).toBe(200);
      const sessionCookie = extractCookiePair(loginResponse, "knowhow_session");
      expect(sessionCookie).toBeDefined();

      // A THIRD, entirely separate request — the only thing carrying state
      // across it is the cookie header set by hand from the previous
      // response, exactly as a browser would.
      const sessionResponse = await fetch(new URL("/api/accounts/session", server.baseURL), {
        headers: { cookie: sessionCookie! },
      });

      expect(sessionResponse.status).toBe(200);
      expect(await sessionResponse.json()).toEqual({ userId: "user-1", tenantId: "tenant-1", role: "admin", projectsEnabled: false, conventionRulesEnabled: false, agentNotesEnabled: false, observationsEnabled: false });
      expect(resolveSession.execute).toHaveBeenCalledWith({ token: "sess-token-abc" });
    });
  });

  describe("register-disabled vs. unknown-route indistinguishability", () => {
    it("POST /register with signup disabled returns byte-identical status/body to a genuinely unknown route", async () => {
      const registerAccount = { execute: vi.fn(async () => ({ tenantId: "tenant-1", userId: "user-1" })) };
      const server = await startServer(buildDeps({ registerAccount, publicSignupEnabled: false }));
      close = server.close;

      const registerResponse = await fetch(new URL("/api/accounts/register", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(REGISTER_BODY),
      });
      const unknownResponse = await fetch(new URL("/api/accounts/this-route-does-not-exist", server.baseURL));

      const registerBody: unknown = await registerResponse.json();
      const unknownBody: unknown = await unknownResponse.json();

      expect(registerResponse.status).toBe(404);
      expect(unknownResponse.status).toBe(404);
      expect(registerBody).toEqual(unknownBody);
      expect(registerBody).toEqual({ error: "not_found" });
      expect(registerAccount.execute).not.toHaveBeenCalled();
    });
  });

  describe("body size cap", () => {
    it("answers 413 for a request body that actually exceeds MAX_BODY_BYTES over the wire", async () => {
      const registerAccount = { execute: vi.fn(async () => ({ tenantId: "tenant-1", userId: "user-1" })) };
      const server = await startServer(buildDeps({ registerAccount }));
      close = server.close;

      // A genuinely large body sent over a real socket — not
      // `readBoundedJsonBody` invoked directly against an in-memory stream
      // (accounts-http-server.test.ts already covers that unit-level case).
      const oversizedPassword = "x".repeat(MAX_BODY_BYTES + 1_000);
      const response = await fetch(new URL("/api/accounts/register", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", ...CSRF_HEADERS },
        body: JSON.stringify({ ...REGISTER_BODY, adminPassword: oversizedPassword }),
      });

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "payload_too_large" });
      expect(registerAccount.execute).not.toHaveBeenCalled();
    });

    it("accepts a normally-sized body on the very same route (the cap isn't rejecting everything)", async () => {
      const registerAccount = { execute: vi.fn(async () => ({ tenantId: "tenant-1", userId: "user-1" })) };
      const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
      const server = await startServer(buildDeps({ registerAccount, login }));
      close = server.close;

      const response = await fetch(new URL("/api/accounts/register", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", ...CSRF_HEADERS },
        body: JSON.stringify(REGISTER_BODY),
      });

      expect(response.status).toBe(201);
      expect(registerAccount.execute).toHaveBeenCalledTimes(1);
    });
  });

  // docs/plans/plan-complete-wiki.md Phase 4 gap-fix — an independent audit
  // found `handleCreateWikiConfluenceExportConfig`/`handleUpdateWikiConfluenceExportConfig`/
  // `handleDisableWikiConfluenceExportConfig` (wiki-export-handlers.ts) fully
  // implemented and unit-tested one layer lower (that file's own header
  // comment: "this phase does not wire these routes into
  // accounts-http-server.ts's route table") but never reachable from a real
  // request. This is the real end-to-end proof that gap-fix closes: an
  // actual `fetch()` POST over a real socket, through `createAccountsServer`'s
  // real dispatch, reaching the real handler and the real use case —
  // stronger than accounts-http-server.test.ts's own dispatch-table-shape
  // tests (which cannot exercise a request body at all, see this file's own
  // header comment on what THIS suite proves that those structurally
  // cannot) and stronger than wiki-export-handlers.test.ts's own
  // handler-level fake-req/fake-response harness.
  describe("wiki Confluence-export-config route reachability", () => {
    it("POST /api/accounts/wiki/confluence-export-config reaches the real handler and use case over a real socket", async () => {
      const createdConfig = {
        tenantId: "tenant-1",
        baseUrl: "https://acme.atlassian.net/wiki",
        spaceKey: "ENG",
        rootPageId: "12345",
        apiTokenCiphertext: Buffer.from("ciphertext"),
        status: "active" as const,
        lastExportAt: null,
        lastExportError: null,
        createdAt: "2026-08-12T00:00:00.000Z",
        updatedAt: "2026-08-12T00:00:00.000Z",
      };
      const createWikiConfluenceExportConfig = { execute: vi.fn().mockResolvedValue(createdConfig) };
      const resolveSession = {
        execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
      };
      const server = await startServer(
        buildDeps({
          resolveSession,
          createWikiConfluenceExportConfig,
          updateWikiConfluenceExportConfig: unexercisedUseCase("updateWikiConfluenceExportConfig"),
          disableWikiConfluenceExportConfig: unexercisedUseCase("disableWikiConfluenceExportConfig"),
          confluenceExportIntervalMs: 604_800_000,
        }),
      );
      close = server.close;

      const response = await fetch(new URL("/api/accounts/wiki/confluence-export-config", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
        body: JSON.stringify({
          baseUrl: "https://acme.atlassian.net/wiki",
          spaceKey: "ENG",
          rootPageId: "12345",
          apiToken: "a-real-looking-api-token",
        }),
      });

      expect(response.status).toBe(201);
      expect(createWikiConfluenceExportConfig.execute).toHaveBeenCalledWith({
        actingRole: "admin",
        tenantId: "tenant-1",
        baseUrl: "https://acme.atlassian.net/wiki",
        spaceKey: "ENG",
        rootPageId: "12345",
        apiToken: "a-real-looking-api-token",
      });
      expect(await response.json()).toEqual({
        confluenceExportConfig: {
          baseUrl: "https://acme.atlassian.net/wiki",
          spaceKey: "ENG",
          rootPageId: "12345",
          status: "active",
          hasApiToken: true,
          lastExportAt: null,
          lastExportError: null,
          createdAt: "2026-08-12T00:00:00.000Z",
          updatedAt: "2026-08-12T00:00:00.000Z",
          exportIntervalMs: 604_800_000,
        },
      });
    });

    it("answers 404, not 500, when the wiki export feature isn't wired (the three use cases absent)", async () => {
      const server = await startServer(buildDeps());
      close = server.close;

      const response = await fetch(new URL("/api/accounts/wiki/confluence-export-config", server.baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
        body: JSON.stringify({ baseUrl: "https://acme.atlassian.net/wiki", spaceKey: "ENG", rootPageId: "12345", apiToken: "a-real-looking-api-token" }),
      });

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    });

    // A follow-up audit noted the reachability proof above only exercised
    // POST — PUT and the disable route were reachable only through
    // wiki-export-handlers.test.ts's handler-level fakes, not the real
    // dispatch table. These two cases close that gap the same way: a real
    // fetch() over a real socket, through createAccountsServer's real
    // dispatch, reaching the real handler and the real use case.
    it("PUT /api/accounts/wiki/confluence-export-config reaches the real handler and use case over a real socket", async () => {
      const updatedConfig = {
        tenantId: "tenant-1",
        baseUrl: "https://acme.atlassian.net/wiki",
        spaceKey: "ENG",
        rootPageId: "67890",
        apiTokenCiphertext: Buffer.from("ciphertext"),
        status: "active" as const,
        lastExportAt: null,
        lastExportError: null,
        createdAt: "2026-08-12T00:00:00.000Z",
        updatedAt: "2026-08-13T00:00:00.000Z",
      };
      const updateWikiConfluenceExportConfig = { execute: vi.fn().mockResolvedValue(updatedConfig) };
      const resolveSession = {
        execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
      };
      const server = await startServer(
        buildDeps({
          resolveSession,
          createWikiConfluenceExportConfig: unexercisedUseCase("createWikiConfluenceExportConfig"),
          updateWikiConfluenceExportConfig,
          disableWikiConfluenceExportConfig: unexercisedUseCase("disableWikiConfluenceExportConfig"),
          confluenceExportIntervalMs: 604_800_000,
        }),
      );
      close = server.close;

      const response = await fetch(new URL("/api/accounts/wiki/confluence-export-config", server.baseURL), {
        method: "PUT",
        headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
        body: JSON.stringify({
          baseUrl: "https://acme.atlassian.net/wiki",
          spaceKey: "ENG",
          rootPageId: "67890",
        }),
      });

      expect(response.status).toBe(200);
      expect(updateWikiConfluenceExportConfig.execute).toHaveBeenCalledWith({
        actingRole: "admin",
        tenantId: "tenant-1",
        baseUrl: "https://acme.atlassian.net/wiki",
        spaceKey: "ENG",
        rootPageId: "67890",
        apiToken: undefined,
        clearApiToken: undefined,
      });
      expect(await response.json()).toEqual({
        confluenceExportConfig: {
          baseUrl: "https://acme.atlassian.net/wiki",
          spaceKey: "ENG",
          rootPageId: "67890",
          status: "active",
          hasApiToken: true,
          lastExportAt: null,
          lastExportError: null,
          createdAt: "2026-08-12T00:00:00.000Z",
          updatedAt: "2026-08-13T00:00:00.000Z",
          exportIntervalMs: 604_800_000,
        },
      });
    });

    it("POST /api/accounts/wiki/confluence-export-config/disable reaches the real handler and use case over a real socket", async () => {
      const disableWikiConfluenceExportConfig = { execute: vi.fn().mockResolvedValue(undefined) };
      const resolveSession = {
        execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role: "admin" as const, sessionId: "session-1" })),
      };
      const server = await startServer(
        buildDeps({
          resolveSession,
          createWikiConfluenceExportConfig: unexercisedUseCase("createWikiConfluenceExportConfig"),
          updateWikiConfluenceExportConfig: unexercisedUseCase("updateWikiConfluenceExportConfig"),
          disableWikiConfluenceExportConfig,
          confluenceExportIntervalMs: 604_800_000,
        }),
      );
      close = server.close;

      const response = await fetch(new URL("/api/accounts/wiki/confluence-export-config/disable", server.baseURL), {
        method: "POST",
        headers: { cookie: "knowhow_session=tok" },
      });

      expect(response.status).toBe(204);
      expect(disableWikiConfluenceExportConfig.execute).toHaveBeenCalledWith({
        actingRole: "admin",
        tenantId: "tenant-1",
      });
    });
  });

  describe("close()", () => {
    it("actually shuts the underlying HTTP server down, not a no-op", async () => {
      const { server, close: closeServer } = createAccountsServer(buildDeps());
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const url = new URL(`http://127.0.0.1:${address.port}/health`);

      // Prove the socket is actually live before closing it, so the
      // rejection below is evidence of a real shutdown, not a server that
      // never started listening in the first place.
      const before = await fetch(url);
      expect(before.status).toBe(200);

      await closeServer();

      await expect(fetch(url)).rejects.toThrow();
    });
  });
});
