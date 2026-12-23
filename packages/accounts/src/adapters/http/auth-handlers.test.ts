// docs/plans/plan-management-plane.md WP3's unit test list, driven through
// the real `createAccountsServer` dispatch (fake use cases, no TCP socket —
// mirrors accounts-http-server.test.ts's own "request listener invoked
// directly" pattern) since the routing/CSRF/rate-limit/session-cookie
// wiring under test lives partly in accounts-http-server.ts's dispatch and
// partly in auth-handlers.ts's route functions — exercising them together
// through one real server is what actually proves the wiring, not just each
// file's internals in isolation.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

import { AlreadyRegisteredError, EmailAlreadyInUseError, InstallClaimedError, InstallUnavailableError, ValidationError, OidcDiscoveryError } from "../../domain/errors.js";
import { hashOpaqueToken } from "../../domain/hash-token.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { createAccountsServer, MAX_BODY_BYTES, type AccountsServerDeps } from "./accounts-http-server.js";
import { handleLoginMethod, handleSsoCallback, resolveAuthenticatedSession, type AuthRouteContext } from "./auth-handlers.js";
import {
  parseCookieValue,
  serializeClearedSessionCookie,
  serializeClearedSsoBindingCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
  ssoBindingCookieName,
} from "./session-cookie.js";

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

/** A fake `Meter` recording every `Counter` it creates, keyed by name, so a
 * test can assert on `.add` calls without a real OTel SDK (rule-testing
 * rule 4 — fakes/mocks only at ports; `Meter` is exactly that port here). */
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

class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  body = "";
  headersSent = false;

  private preset: Record<string, string> = {};

  setHeader(name: string, value: string): this {
    this.preset[name] = value;
    return this;
  }

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    // Node merges headers set earlier with `setHeader`.
    this.headers = { ...this.preset, ...headers };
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
  /** Bypasses `JSON.stringify(body)` and sends these exact bytes instead —
   * needed to exercise `readBoundedJsonBody`'s SyntaxError/oversized-body
   * failure modes, which `body` (always well-formed JSON) can't produce. */
  rawBody?: string;
  remoteAddress?: string;
  /** `POST /register` needs the double-submit CSRF pair; `dispatch` adds a
   * matching one by default. `false` sends none (the refusal tests). */
  csrf?: boolean;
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

/** A minimal structural `AuthRouteContext` for tests that call an exported
 * handler directly rather than through `createAccountsServer`'s dispatch —
 * needed only for the `req.url ?? "/"` fallback branches, which real HTTP
 * requests never hit (Node always sets `IncomingMessage.url`) but the type
 * allows for. */
function directCtx(overrides: Partial<AuthRouteContext["deps"]> = {}): AuthRouteContext {
  return {
    deps: { ...fakeDeps(), ...overrides },
    rateLimiters: { authIp: { tryConsume: () => true }, authEmail: { tryConsume: () => true } },
    metrics: {},
  };
}

/** A bare req with NO `url` property at all (`undefined`), simulating what
 * `new URL(req.url ?? "/", ...)`'s fallback branch guards against. */
function fakeReqWithoutUrl(): IncomingMessage {
  const stream = Readable.from([]);
  return Object.assign(stream, { method: "GET", headers: {}, socket: { remoteAddress: "203.0.113.1" } }) as unknown as IncomingMessage;
}

async function dispatch(server: ReturnType<typeof createAccountsServer>["server"], opts: FakeReqOptions): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  const needsCsrf = opts.url === "/api/accounts/register" && opts.csrf !== false && opts.headers?.["x-csrf-token"] === undefined;
  const withCsrf: FakeReqOptions = needsCsrf ? { ...opts, headers: { ...opts.headers, cookie: "knowhow_csrf=t", "x-csrf-token": "t" } } : opts;
  listener(fakeReq(withCsrf), res as unknown as ServerResponse);
  await finished;
  return res;
}

const REGISTER_INPUT = { companyKey: "acme", companyName: "Acme", adminEmail: "admin@acme.com", adminPassword: "correct-horse-battery" };

// --- resolveAuthenticatedSession (session-auth routes' shared middleware) ---

describe("resolveAuthenticatedSession", () => {
  it("throws AccountsAuthError('missing') when no session cookie is present", async () => {
    const resolveSession = { execute: vi.fn() };
    const req = fakeReq({ url: "/irrelevant" });

    let caught: unknown;
    try {
      await resolveAuthenticatedSession(req, resolveSession);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AccountsAuthError);
    expect((caught as AccountsAuthError).reason).toBe("missing");
    expect(resolveSession.execute).not.toHaveBeenCalled();
  });

  it("throws AccountsAuthError('unauthenticated') when ResolveSession returns {ok:false}", async () => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const req = fakeReq({ url: "/irrelevant", headers: { cookie: `${SESSION_COOKIE_NAME}=stale-token` } });

    let caught: unknown;
    try {
      await resolveAuthenticatedSession(req, resolveSession);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AccountsAuthError);
    expect((caught as AccountsAuthError).reason).toBe("unauthenticated");
    expect(resolveSession.execute).toHaveBeenCalledWith({ token: "stale-token" });
  });

  it("returns the resolved session's userId/tenantId/role/sessionId when ResolveSession succeeds", async () => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "member", sessionId: "session-1" }) };
    const req = fakeReq({ url: "/irrelevant", headers: { cookie: `${SESSION_COOKIE_NAME}=good-token` } });

    const result = await resolveAuthenticatedSession(req, resolveSession);

    expect(result).toEqual({ userId: "user-1", tenantId: "tenant-1", role: "member", sessionId: "session-1" });
  });
});

// --- GET /api/accounts/csrf --------------------------------------------------

describe("GET /api/accounts/csrf", () => {
  it("mints a token, sets it as the knowhow_csrf cookie, and returns it in the body", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/csrf" });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { csrfToken: string };
    expect(typeof body.csrfToken).toBe("string");
    expect(body.csrfToken.length).toBeGreaterThan(0);
    expect(res.headers?.["set-cookie"]).toBe(`knowhow_csrf=${body.csrfToken}; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts`);
  });
});

// --- rate limiting -----------------------------------------------------------

describe("per-IP rate-limit bucketing", () => {
  it("two distinct client IPs (via X-Forwarded-For) get independent buckets", async () => {
    let now = 0;
    const deps = fakeDeps({ now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, { url: "/api/accounts/csrf", headers: { "x-forwarded-for": "1.1.1.1" } });
      expect(res.status).toBe(200);
    }
    const exhausted = await dispatch(server, { url: "/api/accounts/csrf", headers: { "x-forwarded-for": "1.1.1.1" } });
    expect(exhausted.status).toBe(429);

    const otherIp = await dispatch(server, { url: "/api/accounts/csrf", headers: { "x-forwarded-for": "2.2.2.2" } });
    expect(otherIp.status).toBe(200);
  });

  it("with trustedProxyHops 0, buckets by the socket address and ignores X-Forwarded-For entirely", async () => {
    let now = 0;
    const deps = fakeDeps({ now: () => now, trustedProxyHops: 0 });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, { url: "/api/accounts/csrf", remoteAddress: "9.9.9.9", headers: { "x-forwarded-for": `attacker-claims-${i}` } });
      expect(res.status).toBe(200);
    }
    // Same socket address, yet another distinct spoofed XFF value: still the
    // same (now-exhausted) bucket, proving XFF is ignored entirely at hops=0.
    const exhausted = await dispatch(server, { url: "/api/accounts/csrf", remoteAddress: "9.9.9.9", headers: { "x-forwarded-for": "yet-another-claim" } });
    expect(exhausted.status).toBe(429);
  });

  it("ignores a spoofed leftmost X-Forwarded-For entry beyond the trusted hop depth", async () => {
    let now = 0;
    const deps = fakeDeps({ now: () => now, trustedProxyHops: 1 });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, { url: "/api/accounts/csrf", headers: { "x-forwarded-for": `spoofed-${i}, 203.0.113.9` } });
      expect(res.status).toBe(200);
    }
    // Different spoofed leftmost entry, same trusted rightmost entry: still the same (exhausted) bucket.
    const exhausted = await dispatch(server, { url: "/api/accounts/csrf", headers: { "x-forwarded-for": "totally-different-spoof, 203.0.113.9" } });
    expect(exhausted.status).toBe(429);
  });

  it("increments the rate-limit-rejections counter and warns (without the raw request body) on a 429", async () => {
    let now = 0;
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const deps = fakeDeps({ now: () => now, meter });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 10; i++) {
      await dispatch(server, { url: "/api/accounts/csrf", remoteAddress: "203.0.113.1" });
    }
    const res = await dispatch(server, { url: "/api/accounts/csrf", remoteAddress: "203.0.113.1" });

    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toEqual({ error: "rate_limited" });
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "csrf" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "csrf", key: "203.0.113.1" });
    consoleWarnSpy.mockRestore();
  });
});

describe("per-email rate-limit bucketing", () => {
  it("is independent of the per-IP bucket in both directions", async () => {
    let now = 0;
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const deps = fakeDeps({ registerAccount, login, now: () => now });
    const { server } = createAccountsServer(deps);
    const bodyFor = (email: string) => ({ ...REGISTER_INPUT, adminEmail: email });

    // Exhaust the "dup@acme.com" email bucket (capacity 5) from 5 different IPs.
    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: bodyFor("dup@acme.com"), remoteAddress: `203.0.113.${i}` });
      expect(res.status).toBe(201);
    }

    // A 6th attempt for the SAME email, from a BRAND NEW (never-before-seen) IP, is still blocked — the email axis, not the IP axis, is exhausted.
    const blocked = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: bodyFor("dup@acme.com"), remoteAddress: "203.0.113.99" });
    expect(blocked.status).toBe(429);

    // A DIFFERENT email, from an IP that has already been used once, still succeeds — that IP's own bucket (capacity 10) has plenty of room left.
    const otherEmail = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: bodyFor("other@acme.com"), remoteAddress: "203.0.113.0" });
    expect(otherEmail.status).toBe(201);
  });

  it("is case-insensitive — Foo@Example.com and foo@example.com share one bucket", async () => {
    let now = 0;
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const deps = fakeDeps({ registerAccount, login, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/register",
        method: "POST",
        body: { ...REGISTER_INPUT, adminEmail: i % 2 === 0 ? "Dup@Example.com" : "dup@example.com" },
        remoteAddress: `203.0.113.${i}`,
      });
      expect(res.status).toBe(201);
    }
    const blocked = await dispatch(server, {
      url: "/api/accounts/register",
      method: "POST",
      body: { ...REGISTER_INPUT, adminEmail: "DUP@EXAMPLE.COM" },
      remoteAddress: "203.0.113.50",
    });
    expect(blocked.status).toBe(429);
  });
});

// --- GET /api/accounts/install -----------------------------------------------

describe("GET /api/accounts/install", () => {
  it("returns exactly the two booleans, without CSRF or a session", async () => {
    const getInstallStatus = { execute: vi.fn().mockResolvedValue({ claimed: true }) };
    const { server } = createAccountsServer(fakeDeps({ getInstallStatus, publicSignupEnabled: false }));

    const res = await dispatch(server, { url: "/api/accounts/install" });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ claimed: true, signupEnabled: false });
  });

  it("reports an unclaimed install with signup enabled", async () => {
    const { server } = createAccountsServer(fakeDeps({ getInstallStatus: { execute: async () => ({ claimed: false }) } }));
    const res = await dispatch(server, { url: "/api/accounts/install" });
    expect(JSON.parse(res.body)).toEqual({ claimed: false, signupEnabled: true });
  });

  it("is rate-limited per IP like /csrf and reports the 'install' route", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { server } = createAccountsServer(fakeDeps({ getInstallStatus: { execute: async () => ({ claimed: false }) } }));

    for (let i = 0; i < 10; i++) {
      expect((await dispatch(server, { url: "/api/accounts/install" })).status).toBe(200);
    }
    const blocked = await dispatch(server, { url: "/api/accounts/install" });

    expect(blocked.status).toBe(429);
    expect(warn).toHaveBeenCalledWith("accounts: rate limited", { route: "install", key: "203.0.113.1" });
    warn.mockRestore();
  });

  it("answers 503 unavailable when the database read fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { server } = createAccountsServer(fakeDeps({ getInstallStatus: { execute: async () => { throw new Error("db down"); } } }));
    const res = await dispatch(server, { url: "/api/accounts/install" });
    expect(res.status).toBe(503);
    error.mockRestore();
  });
});

// --- POST /api/accounts/register --------------------------------------------

describe("POST /api/accounts/register", () => {
  it("returns 404, identical to an unmapped route, when signup is disabled — checked before rate limiting", async () => {
    const deps = fakeDeps({ publicSignupEnabled: false });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });
    const unmapped = await dispatch(server, { url: "/api/accounts/definitely-not-a-route" });

    expect(res.status).toBe(404);
    expect(res.status).toBe(unmapped.status);
    expect(JSON.parse(res.body)).toEqual(JSON.parse(unmapped.body));
  });

  it("composes RegisterAccount then Login, returning 201 with the session cookie", async () => {
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token-abc", session: {} }) };
    const deps = fakeDeps({ registerAccount, login, sessionTtlMs: 3_600_000 });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ userId: "user-1", tenantId: "tenant-1", role: "admin" });
    expect(registerAccount.execute).toHaveBeenCalledWith(REGISTER_INPUT);
    expect(login.execute).toHaveBeenCalledWith({ email: REGISTER_INPUT.adminEmail, password: REGISTER_INPUT.adminPassword });
    expect(res.headers?.["set-cookie"]).toBe(serializeSessionCookie("sess-token-abc", 3_600_000));
  });

  it("returns 403 csrf, before parsing or touching the use case, without the double-submit pair", async () => {
    const registerAccount = { execute: vi.fn() };
    const { server } = createAccountsServer(fakeDeps({ registerAccount }));

    const missing = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT, csrf: false });
    const mismatch = await dispatch(server, {
      url: "/api/accounts/register",
      method: "POST",
      body: REGISTER_INPUT,
      headers: { cookie: "knowhow_csrf=a", "x-csrf-token": "b" },
    });
    // A cross-site text/plain POST carries no custom header at all.
    const textPlain = await dispatch(server, { url: "/api/accounts/register", method: "POST", rawBody: JSON.stringify(REGISTER_INPUT), headers: { "content-type": "text/plain" }, csrf: false });

    for (const res of [missing, mismatch, textPlain]) {
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: "csrf" });
    }
    expect(registerAccount.execute).not.toHaveBeenCalled();
  });

  it("answers 404 for a disabled gate even without CSRF (the disabled route stays indistinguishable)", async () => {
    const { server } = createAccountsServer(fakeDeps({ publicSignupEnabled: false }));
    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT, csrf: false });
    expect(res.status).toBe(404);
  });

  it("maps InstallClaimedError to 409 install_claimed and logs the refusal with the client IP", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockRejectedValue(new InstallClaimedError()) };
    const { server } = createAccountsServer(fakeDeps({ registerAccount }));

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "install_claimed" });
    expect(warn).toHaveBeenCalledWith("accounts: claim refused", { reason: "claimed", ip: "203.0.113.1" });
    warn.mockRestore();
  });

  it.each([
    ["claimed", new InstallClaimedError()],
    ["race_lost", new InstallClaimedError("race")],
    ["several_tenants", new InstallUnavailableError("several_tenants")],
    ["tenant_not_active", new InstallUnavailableError("tenant_not_active")],
  ])("counts a refused claim with reason %s", async (reason, error) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const registerAccount = { execute: vi.fn().mockRejectedValue(error) };
    const { server } = createAccountsServer(fakeDeps({ registerAccount, meter }));

    await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(meter.counters.get("knowhow.accounts.install.claim.refusals")?.add).toHaveBeenCalledWith(1, { reason });
    warn.mockRestore();
  });

  it("maps InstallUnavailableError to 409 install_unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockRejectedValue(new InstallUnavailableError("several_tenants")) };
    const { server } = createAccountsServer(fakeDeps({ registerAccount }));

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "install_unavailable" });
    warn.mockRestore();
  });

  it("logs a successful claim with user, tenant and client IP", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const { server } = createAccountsServer(fakeDeps({ registerAccount, login }));

    await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(info).toHaveBeenCalledWith("accounts: install claimed", { userId: "user-1", tenantId: "tenant-1", ip: "203.0.113.1" });
    info.mockRestore();
  });

  it("returns 400 invalid_argument when the body fails schema validation", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: { companyKey: "" } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("maps RegisterAccount's ValidationError to 400 with the offending field", async () => {
    const registerAccount = { execute: vi.fn().mockRejectedValue(new ValidationError("adminEmail", "must be an email address")) };
    const deps = fakeDeps({ registerAccount });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "adminEmail" });
  });

  it("maps AlreadyRegisteredError to 409", async () => {
    const registerAccount = { execute: vi.fn().mockRejectedValue(new AlreadyRegisteredError("acme")) };
    const deps = fakeDeps({ registerAccount });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "already_registered" });
  });

  it("does NOT log via console.error for a non-503 mapped error (only the 503/'unavailable' row is operator-worthy)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockRejectedValue(new ValidationError("adminEmail", "must be an email address")) };
    const deps = fakeDeps({ registerAccount });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(400);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("maps EmailAlreadyInUseError to 409", async () => {
    const registerAccount = { execute: vi.fn().mockRejectedValue(new EmailAlreadyInUseError("admin@acme.com")) };
    const deps = fakeDeps({ registerAccount });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "email_in_use" });
  });

  it("returns 503 (bounded, no hang) and logs, when RegisterAccount rejects unexpectedly", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const deps = fakeDeps({ registerAccount });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("returns 503 when Login rejects unexpectedly, even though RegisterAccount already succeeded", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const deps = fakeDeps({ registerAccount, login });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("register"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("returns 503 (mapped like any other unrecognized rejection) when Login resolves {ok:false} immediately after RegisterAccount created the same user", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const deps = fakeDeps({ registerAccount, login });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("register"), expect.objectContaining({ message: expect.stringContaining("Login rejected immediately") }));
    consoleErrorSpy.mockRestore();
  });

  it("returns 400 invalid_argument (not 413/500) for malformed JSON, distinct from a schema-invalid-but-well-formed body", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", rawBody: "{not valid json" });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("returns 413 payload_too_large when the body exceeds MAX_BODY_BYTES", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", rawBody: "a".repeat(MAX_BODY_BYTES + 1) });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
  });

  it("returns 400 invalid_argument (not a crash) for a well-formed but top-level-null JSON body", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/register", method: "POST", rawBody: "null" });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("logs the registration attempt with companyKey (never the email) before calling the use cases", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token", session: {} }) };
    const deps = fakeDeps({ registerAccount, login });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: registration attempt", { companyKey: REGISTER_INPUT.companyKey });
    consoleInfoSpy.mockRestore();
  });

  it("logs the created session's userId/tenantId on success", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token", session: {} }) };
    const deps = fakeDeps({ registerAccount, login });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: session created", { userId: "user-1", tenantId: "tenant-1" });
    consoleInfoSpy.mockRestore();
  });

  it("does not consult the per-email rate limiter when adminEmail is present but not a string (never blocks, never crashes)", async () => {
    const deps = fakeDeps();
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 6; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/register",
        method: "POST",
        body: { ...REGISTER_INPUT, adminEmail: 12345 },
        remoteAddress: `203.0.113.${i}`,
      });
      // Schema validation rejects the non-string adminEmail every time — the
      // point under test is that it's ALWAYS 400 (schema failure), never 429
      // (which would mean a bogus "12345" email candidate got bucketed).
      expect(res.status).toBe(400);
    }
  });

  it("trims whitespace around adminEmail before bucketing, so ' dup@acme.com ' and 'dup@acme.com' share one bucket, and reports the 'register' route/key on the block", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const deps = fakeDeps({ registerAccount, login });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/register",
        method: "POST",
        body: { ...REGISTER_INPUT, adminEmail: "  dup@acme.com  " },
        remoteAddress: `203.0.113.${i}`,
      });
      expect(res.status).toBe(201);
    }
    const blocked = await dispatch(server, {
      url: "/api/accounts/register",
      method: "POST",
      body: { ...REGISTER_INPUT, adminEmail: "dup@acme.com" },
      remoteAddress: "203.0.113.50",
    });
    expect(blocked.status).toBe(429);
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "register", key: "email:dup@acme.com" });
    consoleWarnSpy.mockRestore();
  });

  it("is rate-limited per-IP (distinct from the per-email bucket) and reports the 'register' route", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const deps = fakeDeps({ registerAccount, login, meter });
    const { server } = createAccountsServer(deps);

    // Same IP, a DISTINCT email each time so only the IP-axis bucket (capacity 10) is at risk of exhaustion.
    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/register",
        method: "POST",
        body: { ...REGISTER_INPUT, adminEmail: `user${i}@acme.com` },
        remoteAddress: "203.0.113.7",
      });
      expect(res.status).toBe(201);
    }
    const blocked = await dispatch(server, {
      url: "/api/accounts/register",
      method: "POST",
      body: { ...REGISTER_INPUT, adminEmail: "user-final@acme.com" },
      remoteAddress: "203.0.113.7",
    });

    expect(blocked.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "register" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "register", key: "203.0.113.7" });
    consoleWarnSpy.mockRestore();
  });
});

// --- POST /api/accounts/login ------------------------------------------------

describe("POST /api/accounts/login", () => {
  it("returns 403 csrf when the CSRF header is missing", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/login", method: "POST", body: { email: "a@acme.com", password: "pw" } });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "csrf" });
  });

  it("returns 403 csrf when the CSRF header doesn't match the cookie", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "a@acme.com", password: "pw" },
      headers: { cookie: "knowhow_csrf=cookie-value", "x-csrf-token": "different-value" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "csrf" });
  });

  it("succeeds with 200 and the session cookie when the CSRF header matches the cookie", async () => {
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token-xyz", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const deps = fakeDeps({ login, resolveSession, sessionTtlMs: 3_600_000 });
    const { server } = createAccountsServer(deps);
    const csrfToken = "matching-token";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "admin@acme.com", password: "pw" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ userId: "user-1", tenantId: "tenant-1", role: "admin" });
    expect(res.headers?.["set-cookie"]).toBe(serializeSessionCookie("sess-token-xyz", 3_600_000));
    expect(resolveSession.execute).toHaveBeenCalledWith({ token: "sess-token-xyz" });
  });

  it("login miss returns a uniform 401, increments the failure counter, and warns without the password", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const login = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const deps = fakeDeps({ login, meter });
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "victim@acme.com", password: "super-secret-pw" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
    expect(meter.counters.get("knowhow.accounts.login.failures")?.add).toHaveBeenCalledWith(1);
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: failed login attempt", { email: "victim@acme.com" });
    const loggedPayload = JSON.stringify(consoleWarnSpy.mock.calls);
    expect(loggedPayload).not.toContain("super-secret-pw");
    consoleWarnSpy.mockRestore();
  });

  it("returns 503 (bounded, no hang) and logs, when Login rejects unexpectedly", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const login = { execute: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const deps = fakeDeps({ login });
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "a@acme.com", password: "pw" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("login"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("returns 400 invalid_argument when the body fails schema validation", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const csrfToken = "t";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "a@acme.com" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("returns 413 payload_too_large (not the schema-validation 400) when the body exceeds MAX_BODY_BYTES", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const csrfToken = "t";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      rawBody: "a".repeat(MAX_BODY_BYTES + 1),
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
  });

  it("does not consult the per-email rate limiter when the 'email' field is missing/non-string (never blocks, never crashes)", async () => {
    const { server } = createAccountsServer(fakeDeps());
    const csrfToken = "t";
    const csrfHeaders = { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken };

    for (let i = 0; i < 6; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/login",
        method: "POST",
        body: { email: 12345, password: "pw" },
        headers: csrfHeaders,
        remoteAddress: `203.0.113.${i}`,
      });
      // Schema validation rejects the non-string email every time — always 400
      // (schema failure), never 429 (which would mean an "email:undefined"
      // candidate got bucketed despite no real email being present).
      expect(res.status).toBe(400);
    }
  });

  it("returns 503 when ResolveSession resolves {ok:false} immediately after a successful Login", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const deps = fakeDeps({ login, resolveSession });
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "admin@acme.com", password: "pw" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("login"), expect.objectContaining({ message: expect.stringContaining("ResolveSession rejected a session Login just minted") }));
    consoleErrorSpy.mockRestore();
  });

  it("logs the created session's userId/tenantId on success", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const deps = fakeDeps({ login, resolveSession });
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";

    await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "admin@acme.com", password: "pw" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: session created", { userId: "user-1", tenantId: "tenant-1" });
    consoleInfoSpy.mockRestore();
  });

  it("a login miss doesn't throw when no Meter/metrics were configured (loginFailures counter is optional)", async () => {
    const login = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const deps = fakeDeps({ login }); // no `meter` override — ctx.metrics.loginFailures is undefined
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";

    const res = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "victim@acme.com", password: "wrong" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
    });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("is rate-limited per-email using the 'email' body field, independent of the per-IP bucket, reporting the 'login' route/key on the block", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const deps = fakeDeps({ login, resolveSession });
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";
    const csrfHeaders = { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken };

    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/login",
        method: "POST",
        body: { email: "dup@acme.com", password: "pw" },
        headers: csrfHeaders,
        remoteAddress: `203.0.113.${i}`,
      });
      expect(res.status).toBe(200);
    }
    const blocked = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "dup@acme.com", password: "pw" },
      headers: csrfHeaders,
      remoteAddress: "203.0.113.99",
    });
    expect(blocked.status).toBe(429);
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "login", key: "email:dup@acme.com" });
    consoleWarnSpy.mockRestore();
  });

  it("shares the SAME normalized (trimmed+lowercased) per-email bucket as /login-method", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const deps = fakeDeps({ resolveLoginMethod, login, resolveSession });
    const { server } = createAccountsServer(deps);

    // Exhaust the email bucket for "dup@acme.com" purely via /login-method, from 5 distinct IPs.
    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, { url: "/api/accounts/login-method?email=dup@acme.com", remoteAddress: `203.0.113.${i}` });
      expect(res.status).toBe(200);
    }

    // A DIFFERENTLY-CASED /login attempt for the same email, from a brand-new IP, must still collide with that same bucket.
    const csrfToken = "t";
    const blocked = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "DUP@ACME.com", password: "pw" },
      headers: { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
      remoteAddress: "203.0.113.99",
    });
    expect(blocked.status).toBe(429);
  });

  it("is rate-limited per-IP, reporting the 'login' route", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const deps = fakeDeps({ login, resolveSession, meter });
    const { server } = createAccountsServer(deps);
    const csrfToken = "t";
    const csrfHeaders = { cookie: `knowhow_csrf=${csrfToken}`, "x-csrf-token": csrfToken };

    // Same IP, a DISTINCT email each time so only the IP-axis bucket is exercised.
    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/login",
        method: "POST",
        body: { email: `user${i}@acme.com`, password: "pw" },
        headers: csrfHeaders,
        remoteAddress: "203.0.113.8",
      });
      expect(res.status).toBe(200);
    }
    const blocked = await dispatch(server, {
      url: "/api/accounts/login",
      method: "POST",
      body: { email: "user-final@acme.com", password: "pw" },
      headers: csrfHeaders,
      remoteAddress: "203.0.113.8",
    });

    expect(blocked.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "login" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "login", key: "203.0.113.8" });
    consoleWarnSpy.mockRestore();
  });
});

// --- session cookie round trip / exact attributes ----------------------------

describe("session cookie lifecycle", () => {
  it("is set on the register response and cleared (exact attributes both times) on logout, round-tripping through the request Cookie header", async () => {
    const registerAccount = { execute: vi.fn().mockResolvedValue({ tenantId: "tenant-1", userId: "user-1" }) };
    const login = { execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token-abc", session: {} }) };
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const logout = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ registerAccount, login, resolveSession, logout, sessionTtlMs: 3_600_000 });
    const { server } = createAccountsServer(deps);

    const registerRes = await dispatch(server, { url: "/api/accounts/register", method: "POST", body: REGISTER_INPUT });
    expect(registerRes.status).toBe(201);
    const setCookie = registerRes.headers?.["set-cookie"];
    expect(setCookie).toBe("knowhow_session=sess-token-abc; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=3600");

    const sessionCookieValue = parseCookieValue(setCookie, SESSION_COOKIE_NAME);
    expect(sessionCookieValue).toBe("sess-token-abc");

    const logoutRes = await dispatch(server, {
      url: "/api/accounts/logout",
      method: "POST",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieValue}` },
    });

    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers?.["set-cookie"]).toBe(serializeClearedSessionCookie());
    expect(logoutRes.headers?.["set-cookie"]).toBe("knowhow_session=; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=0");
    expect(logout.execute).toHaveBeenCalledWith({ tenantId: "tenant-1", sessionId: "session-1" });
  });
});

// --- POST /api/accounts/logout ------------------------------------------------

describe("POST /api/accounts/logout", () => {
  it("returns 401 unauthenticated when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/logout", method: "POST" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("returns 401 unauthenticated when the session cookie doesn't resolve (expired/revoked/unknown)", async () => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/logout", method: "POST", headers: { cookie: `${SESSION_COOKIE_NAME}=stale` } });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("ignores a caller-supplied tenantId in the body/query, using only the session's own tenantId", async () => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "real-tenant", role: "admin", sessionId: "session-1" }) };
    const logout = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, logout });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/logout?tenantId=attacker-tenant",
      method: "POST",
      headers: { cookie: `${SESSION_COOKIE_NAME}=whatever` },
      body: { tenantId: "attacker-tenant" },
    });

    expect(res.status).toBe(204);
    expect(logout.execute).toHaveBeenCalledWith({ tenantId: "real-tenant", sessionId: "session-1" });
    expect(logout.execute).not.toHaveBeenCalledWith(expect.objectContaining({ tenantId: "attacker-tenant" }));
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/logout", method: "POST", headers: { cookie: `${SESSION_COOKIE_NAME}=whatever` } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("logout"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("returns 503 when Logout.execute itself rejects, distinct from a ResolveSession rejection", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const logout = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession, logout });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/logout", method: "POST", headers: { cookie: `${SESSION_COOKIE_NAME}=whatever` } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("logout"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("logs the revoked session's userId/tenantId/sessionId on success", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "admin", sessionId: "session-1" }) };
    const logout = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, logout });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/logout", method: "POST", headers: { cookie: `${SESSION_COOKIE_NAME}=whatever` } });

    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: session revoked", { userId: "user-1", tenantId: "tenant-1", sessionId: "session-1" });
    consoleInfoSpy.mockRestore();
  });
});

// --- GET /api/accounts/session ------------------------------------------------

describe("GET /api/accounts/session", () => {
  it("echoes the resolved session", async () => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role: "member", sessionId: "session-1" }) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/session", headers: { cookie: `${SESSION_COOKIE_NAME}=tok` } });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ userId: "user-1", tenantId: "tenant-1", role: "member", projectsEnabled: false, conventionRulesEnabled: false, agentNotesEnabled: false });
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/session" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("ignores a caller-supplied tenantId query param, using only the session's own tenantId", async () => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "real-tenant", role: "admin", sessionId: "session-1" }) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/session?tenantId=attacker-tenant",
      headers: { cookie: `${SESSION_COOKIE_NAME}=tok` },
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ userId: "user-1", tenantId: "real-tenant", role: "admin", projectsEnabled: false, conventionRulesEnabled: false, agentNotesEnabled: false });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/session", headers: { cookie: `${SESSION_COOKIE_NAME}=tok` } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("session"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });
});

const BINDING = { stateHash: "ab".repeat(32), secret: "binding-secret" };

// --- spec-sso.md R7-R14's login-flow routes (plan-sso-delivery.md Phase 5) --

describe("GET /api/accounts/login-method", () => {
  it("returns 404 when SSO isn't wired (resolveLoginMethod absent, ACCOUNTS_SSO_ENABLED=false)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/login-method?email=a@acme.com" });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("returns {method:'password'} for an email with no matching SSO config", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password" }) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/login-method?email=a@acme.com" });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ method: "password" });
    expect(resolveLoginMethod.execute).toHaveBeenCalledWith({ email: "a@acme.com" });
  });

  it("returns {method:'sso', startUrl} for a domain-matched email, with the binding secret in a cookie and never in the body", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "sso", passwordAllowed: false, startUrl: "https://idp.example.com/authorize", browserBinding: BINDING }) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/login-method?email=employee@acme.com" });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ method: "sso", startUrl: "https://idp.example.com/authorize", passwordAllowed: false });
    expect(res.body).not.toContain(BINDING.secret);
    expect(res.headers?.["set-cookie"]).toBe("knowhow_sso_abababababababab=binding-secret; HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=600");
  });

  it("returns 400 invalid_argument for a missing/empty email query param, without calling the use case", async () => {
    const resolveLoginMethod = { execute: vi.fn() };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/login-method" });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(resolveLoginMethod.execute).not.toHaveBeenCalled();
  });

  it("is bounded by BOTH the per-IP and per-email rate limiters, same buckets /login already shares, reporting the 'login-method' route/key on the block", async () => {
    let now = 0;
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password" }) };
    const deps = fakeDeps({ resolveLoginMethod, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, { url: "/api/accounts/login-method?email=dup@acme.com", remoteAddress: `203.0.113.${i}` });
      expect(res.status).toBe(200);
    }
    const blocked = await dispatch(server, { url: "/api/accounts/login-method?email=dup@acme.com", remoteAddress: "203.0.113.99" });
    expect(blocked.status).toBe(429);
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "login-method", key: "email:dup@acme.com" });
    consoleWarnSpy.mockRestore();
  });

  it("P10: answers 503 idp_unavailable when an enforced tenant's IdP discovery fails", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockRejectedValue(new OidcDiscoveryError("https://idp.example.com", "unreachable")) };
    const { server } = createAccountsServer(fakeDeps({ resolveLoginMethod }));

    const res = await dispatch(server, { url: "/api/accounts/login-method?email=a@acme.com" });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "idp_unavailable" });
  });

  it("returns 503 when ResolveLoginMethod itself rejects", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveLoginMethod = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/login-method?email=a@acme.com" });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("login-method"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("trims whitespace around the email query param before calling the use case", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password" }) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/login-method?email=%20%20a%40acme.com%20%20" });

    expect(res.status).toBe(200);
    expect(resolveLoginMethod.execute).toHaveBeenCalledWith({ email: "a@acme.com" });
  });

  it("is rate-limited per-IP (distinct from the per-email bucket), reporting the 'login-method' route", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password" }) };
    const deps = fakeDeps({ resolveLoginMethod, meter });
    const { server } = createAccountsServer(deps);

    // Same IP, a DISTINCT email each time so only the IP-axis bucket is exercised.
    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, { url: `/api/accounts/login-method?email=user${i}@acme.com`, remoteAddress: "203.0.113.6" });
      expect(res.status).toBe(200);
    }
    const blocked = await dispatch(server, { url: "/api/accounts/login-method?email=user-final@acme.com", remoteAddress: "203.0.113.6" });

    expect(blocked.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "login-method" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "login-method", key: "203.0.113.6" });
    consoleWarnSpy.mockRestore();
  });

  it("falls back to the root path (no crash) when req.url is undefined, still requiring an email query param", async () => {
    const resolveLoginMethod = { execute: vi.fn() };
    const ctx = directCtx({ resolveLoginMethod });
    const res = new FakeResponse();
    const finished = new Promise<void>((resolve) => res.on("finish", resolve));

    await handleLoginMethod(fakeReqWithoutUrl(), res as unknown as ServerResponse, ctx);
    await finished;

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(resolveLoginMethod.execute).not.toHaveBeenCalled();
  });
});

describe("POST /api/accounts/sso/start", () => {
  it("P10: answers 503 idp_unavailable, not sso_not_configured, when an unenforced tenant's IdP is down", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password", idpUnavailable: true }) };
    const { server } = createAccountsServer(fakeDeps({ resolveLoginMethod }));

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "a@acme.com" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "idp_unavailable" });
  });

  it("returns 404 not_found when SSO isn't wired", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "a@acme.com" } });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("returns 400 invalid_argument for malformed JSON", async () => {
    const resolveLoginMethod = { execute: vi.fn() };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", rawBody: "{not valid json" });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(resolveLoginMethod.execute).not.toHaveBeenCalled();
  });

  it("returns 413 payload_too_large (not the schema-validation 400) when the body exceeds MAX_BODY_BYTES", async () => {
    const resolveLoginMethod = { execute: vi.fn() };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", rawBody: "a".repeat(MAX_BODY_BYTES + 1) });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
    expect(resolveLoginMethod.execute).not.toHaveBeenCalled();
  });

  it("P10: answers 503 idp_unavailable when an enforced tenant's IdP discovery fails", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockRejectedValue(new OidcDiscoveryError("https://idp.example.com", "unreachable")) };
    const { server } = createAccountsServer(fakeDeps({ resolveLoginMethod }));

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "a@acme.com" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "idp_unavailable" });
  });

  it("returns 503 when ResolveLoginMethod itself rejects", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveLoginMethod = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "a@acme.com" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("sso-start"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("is rate-limited per-IP (distinct from the per-email bucket), reporting the 'sso-start' route", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "sso", startUrl: "https://idp.example.com/authorize", browserBinding: BINDING }) };
    const deps = fakeDeps({ resolveLoginMethod, meter });
    const { server } = createAccountsServer(deps);

    // Same IP, a DISTINCT email each time so only the IP-axis bucket is exercised.
    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: `user${i}@acme.com` }, remoteAddress: "203.0.113.9" });
      expect(res.status).toBe(200);
    }
    const blocked = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "user-final@acme.com" }, remoteAddress: "203.0.113.9" });

    expect(blocked.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "sso-start" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "sso-start", key: "203.0.113.9" });
    consoleWarnSpy.mockRestore();
  });

  it("returns {startUrl} for an email that resolves to SSO", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "sso", startUrl: "https://idp.example.com/authorize", browserBinding: BINDING }) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "employee@acme.com" } });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ startUrl: "https://idp.example.com/authorize" });
    expect(res.headers?.["set-cookie"]).toContain("=binding-secret; HttpOnly");
  });

  it("returns 400 sso_not_configured for an email that resolves to password", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "password" }) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "a@acme.com" } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "sso_not_configured" });
  });

  it("returns 400 invalid_argument for a malformed body", async () => {
    const resolveLoginMethod = { execute: vi.fn() };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: {} });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(resolveLoginMethod.execute).not.toHaveBeenCalled();
  });

  it("is case-insensitive and trims the email before both the rate-limit key and the use-case call", async () => {
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "sso", startUrl: "https://idp.example.com/authorize", browserBinding: BINDING }) };
    const deps = fakeDeps({ resolveLoginMethod });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/start", method: "POST", body: { email: "  Employee@ACME.com  " } });

    expect(res.status).toBe(200);
    expect(resolveLoginMethod.execute).toHaveBeenCalledWith({ email: "employee@acme.com" });
  });

  // Same AUTH_IP_LIMIT/AUTH_EMAIL_LIMIT buckets /login-method and /login
  // already share (Security review — "Existing rate limiters extended for
  // sso/start/login-method"), verified directly at this route rather than
  // only asserted in prose.
  it("is bounded by BOTH the per-IP and per-email rate limiters, same buckets /login-method already shares", async () => {
    let now = 0;
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const resolveLoginMethod = { execute: vi.fn().mockResolvedValue({ method: "sso", startUrl: "https://idp.example.com/authorize", browserBinding: BINDING }) };
    const deps = fakeDeps({ resolveLoginMethod, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 5; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/sso/start",
        method: "POST",
        body: { email: "dup@acme.com" },
        remoteAddress: `203.0.113.${i}`,
      });
      expect(res.status).toBe(200);
    }
    const blocked = await dispatch(server, {
      url: "/api/accounts/sso/start",
      method: "POST",
      body: { email: "dup@acme.com" },
      remoteAddress: "203.0.113.99",
    });
    expect(blocked.status).toBe(429);
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "sso-start", key: "email:dup@acme.com" });
    consoleWarnSpy.mockRestore();
  });
});

describe("GET /api/accounts/sso/callback", () => {
  function ssoCallbackDeps(overrides: Partial<ReturnType<typeof fakeDeps>> = {}) {
    return fakeDeps({ oidcRedirectUri: "https://knowhow.example.com/api/accounts/sso/callback", ...overrides });
  }

  it("returns 404 not_found when SSO isn't wired at all (completeOidcLogin/oidcRedirectUri both absent)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=abc&state=xyz" });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("returns 404 when completeOidcLogin is present but oidcRedirectUri is missing (the matched-pair invariant, half-configured)", async () => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn() };
    const deps = fakeDeps({ completeOidcLogin }); // no oidcRedirectUri override
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=abc&state=xyz" });

    expect(res.status).toBe(404);
    expect(completeOidcLogin.execute).not.toHaveBeenCalled();
  });

  it("returns 404 when oidcRedirectUri is present but completeOidcLogin is missing (the matched-pair invariant, the other half)", async () => {
    const deps = ssoCallbackDeps(); // oidcRedirectUri set, but no completeOidcLogin override
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=abc&state=xyz" });

    expect(res.status).toBe(404);
  });

  it("counts an IdP error redirect as sso.login.failures{reason:idp_error}", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const completeOidcLogin = { execute: vi.fn(), abandon: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false) };
    const { server } = createAccountsServer(ssoCallbackDeps({ completeOidcLogin, meter }));

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?error=access_denied&state=state-1" });
    // A second or forged callback matches no pending attempt and is not counted.
    await dispatch(server, { url: "/api/accounts/sso/callback?error=access_denied&state=state-1" });
    expect(meter.counters.get("knowhow.accounts.sso.login.failures")?.add).toHaveBeenCalledTimes(1);

    expect(res.status).toBe(302);
    expect(meter.counters.get("knowhow.accounts.sso.login.failures")?.add).toHaveBeenCalledWith(1, { reason: "idp_error" });
    expect(completeOidcLogin.execute).not.toHaveBeenCalled();
  });

  it("still sends the browser back to the login page when the refused attempt cannot be ended", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const completeOidcLogin = { execute: vi.fn(), abandon: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const meter = fakeMeter();
    const { server } = createAccountsServer(ssoCallbackDeps({ completeOidcLogin, meter }));

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?error=access_denied&state=state-1" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin/login?ssoError=sign_in_failed");
    expect(meter.counters.get("knowhow.accounts.sso.callback.errors")!.add).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("on success: 302s to /admin with the session cookie set, calls CompleteOidcLogin with the fixed redirectUri, and logs the created session", async () => {
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const completeOidcLogin = {
      abandon: vi.fn(),
      execute: vi.fn().mockResolvedValue({ ok: true, token: "sess-token-xyz", session: { userId: "user-1", tenantId: "tenant-1" } }),
    };
    const deps = ssoCallbackDeps({ completeOidcLogin, sessionTtlMs: 3_600_000 });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=auth-code-1&state=state-1" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin");
    const stateHash = hashOpaqueToken("state-1").toString("hex");
    expect(res.headers?.["set-cookie"]).toEqual([serializeSessionCookie("sess-token-xyz", 3_600_000), serializeClearedSsoBindingCookie(stateHash)]);
    expect(completeOidcLogin.execute).toHaveBeenCalledWith({
      browserBinding: undefined,
      state: "state-1",
      authorizationCode: "auth-code-1",
      redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
    });
    expect(consoleInfoSpy).toHaveBeenCalledWith("accounts: sso session created", { userId: "user-1", tenantId: "tenant-1" });
    consoleInfoSpy.mockRestore();
  });

  it("passes this attempt's own binding cookie to CompleteOidcLogin", async () => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn().mockResolvedValue({ ok: false, reason: "invalid_or_expired_attempt" }) };
    const { server } = createAccountsServer(ssoCallbackDeps({ completeOidcLogin }));
    const name = ssoBindingCookieName(hashOpaqueToken("state-1").toString("hex"));

    await dispatch(server, {
      url: "/api/accounts/sso/callback?code=auth-code-1&state=state-1",
      headers: { cookie: `knowhow_sso_other=nope; ${name}=binding-secret` },
    });

    expect(completeOidcLogin.execute).toHaveBeenCalledWith(expect.objectContaining({ browserBinding: "binding-secret" }));
  });

  it.each([
    ["idp_unavailable", "idp_unavailable"],
    ["domain_not_allowed", "domain_not_allowed"],
    ["email_not_verified", "email_not_verified"],
    ["invalid_or_expired_attempt", "sign_in_failed"],
    ["unauthenticated", "sign_in_failed"],
  ])("on a %s rejection, 302s to /admin/login?ssoError=%s with NO session cookie set", async (reason, expectedQueryValue) => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn().mockResolvedValue({ ok: false, reason }) };
    const deps = ssoCallbackDeps({ completeOidcLogin });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=auth-code-1&state=state-1" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe(`/admin/login?ssoError=${expectedQueryValue}`);
    // Only the binding cookie, cleared: no session.
    expect(res.headers?.["set-cookie"]).toBe(serializeClearedSsoBindingCookie(hashOpaqueToken("state-1").toString("hex")));
  });

  it("logs the rejection reason via console.warn on a failed exchange", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn().mockResolvedValue({ ok: false, reason: "domain_not_allowed" }) };
    const deps = ssoCallbackDeps({ completeOidcLogin });
    const { server } = createAccountsServer(deps);

    await dispatch(server, { url: "/api/accounts/sso/callback?code=auth-code-1&state=state-1" });

    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: sso callback rejected", { reason: "domain_not_allowed" });
    consoleWarnSpy.mockRestore();
  });

  it("redirects to the generic sign_in_failed error without calling the use case when BOTH code and state are missing", async () => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn() };
    const deps = ssoCallbackDeps({ completeOidcLogin });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin/login?ssoError=sign_in_failed");
    expect(completeOidcLogin.execute).not.toHaveBeenCalled();
  });

  it("redirects to the generic sign_in_failed error without calling the use case when code is present but state is missing", async () => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn() };
    const deps = ssoCallbackDeps({ completeOidcLogin });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=auth-code-1" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin/login?ssoError=sign_in_failed");
    expect(completeOidcLogin.execute).not.toHaveBeenCalled();
  });

  it("redirects to the generic sign_in_failed error without calling the use case when state is present but code is missing", async () => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn() };
    const deps = ssoCallbackDeps({ completeOidcLogin });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?state=state-1" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin/login?ssoError=sign_in_failed");
    expect(completeOidcLogin.execute).not.toHaveBeenCalled();
  });

  it("redirects to the generic sign_in_failed error (rather than a raw 500) when CompleteOidcLogin itself rejects, logging the real cause", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const meter = fakeMeter();
    const deps = ssoCallbackDeps({ completeOidcLogin, meter });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=auth-code-1&state=state-1" });

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin/login?ssoError=sign_in_failed");
    expect(meter.counters.get("knowhow.accounts.sso.callback.errors")!.add).toHaveBeenCalledExactlyOnceWith(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("sso callback failed"), expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("is bounded ONLY by the per-IP rate limiter (no email available before exchange), reporting the 'sso-callback' route", async () => {
    let now = 0;
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn().mockResolvedValue({ ok: false, reason: "unauthenticated" }) };
    const deps = ssoCallbackDeps({ completeOidcLogin, now: () => now, meter });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, { url: "/api/accounts/sso/callback?code=c&state=s", remoteAddress: "203.0.113.5" });
      expect(res.status).toBe(302);
    }
    const blocked = await dispatch(server, { url: "/api/accounts/sso/callback?code=c&state=s", remoteAddress: "203.0.113.5" });
    expect(blocked.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "sso-callback" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "sso-callback", key: "203.0.113.5" });
    consoleWarnSpy.mockRestore();
  });

  it("falls back to the root path (no crash) when req.url is undefined, redirecting to sign_in_failed (no code/state to read)", async () => {
    const completeOidcLogin = { abandon: vi.fn(), execute: vi.fn() };
    const ctx = directCtx({ completeOidcLogin, oidcRedirectUri: "https://knowhow.example.com/api/accounts/sso/callback" });
    const res = new FakeResponse();
    const finished = new Promise<void>((resolve) => res.on("finish", resolve));

    await handleSsoCallback(fakeReqWithoutUrl(), res as unknown as ServerResponse, ctx);
    await finished;

    expect(res.status).toBe(302);
    expect(res.headers?.location).toBe("/admin/login?ssoError=sign_in_failed");
    expect(completeOidcLogin.execute).not.toHaveBeenCalled();
  });
});
