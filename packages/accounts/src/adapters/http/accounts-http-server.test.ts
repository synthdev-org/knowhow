// Unit coverage for accounts-http-server.ts's WP1 scope: the request
// listener invoked directly against a fake req/res pair, no TCP socket ever
// bound — mirrors apps/server/src/__tests__/skills-server.test.ts's own
// "createXServer request handling (no socket)" pattern (rule-testing rule 4:
// node:http IS the port/SDK boundary here).
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

import {
  createAccountsServer,
  MAX_BODY_BYTES,
  parsePositiveIntParam,
  PayloadTooLargeError,
  readBoundedJsonBody,
  type AccountsServerDeps,
} from "./accounts-http-server.js";

/** A stub satisfying every `Pick<UseCase, "execute">` port in
 * `AccountsServerDeps` — none of these are called by any WP1 route
 * (/health, /ready, and 404 are the only branches this phase), so each just
 * throws if it ever is, making an accidental future call to it in this test
 * file loud rather than silently returning `undefined`. */
function unexercisedUseCase(): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error("not exercised by any WP1 route");
    },
  };
}

function fakeDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  return {
    registerAccount: unexercisedUseCase(),
    login: unexercisedUseCase(),
    logout: unexercisedUseCase(),
    resolveSession: unexercisedUseCase(),
    inviteMember: unexercisedUseCase(),
    acceptInvitation: unexercisedUseCase(),
    listMembers: unexercisedUseCase(),
    changeRole: unexercisedUseCase(),
    removeMember: unexercisedUseCase(),
    revokeInvitation: unexercisedUseCase(),
    requestPasswordReset: unexercisedUseCase(),
    resetPassword: unexercisedUseCase(),
    issueAccountApiKey: unexercisedUseCase(),
    listAccountApiKeys: unexercisedUseCase(),
    revokeAccountApiKey: unexercisedUseCase(),
    registerAccountOAuthClient: unexercisedUseCase(),
    listAccountOAuthClients: unexercisedUseCase(),
    revokeAccountOAuthClient: unexercisedUseCase(),
    createAccountWebhookContainer: unexercisedUseCase(),
    updateAccountWebhookContainer: unexercisedUseCase(),
    disableAccountWebhookContainer: unexercisedUseCase(),
    issueAccountWebhookToken: unexercisedUseCase(),
    listAccountWebhookTokens: unexercisedUseCase(),
    revokeAccountWebhookToken: unexercisedUseCase(),
    getAccountWebhookContainerHealth: unexercisedUseCase(),
    
    listConflicts: unexercisedUseCase(),
    dismissConflict: unexercisedUseCase(),
    revertResolution: unexercisedUseCase(),
    getConnectorHealth: unexercisedUseCase(),
    getConnectorFailingDocuments: unexercisedUseCase(),
    getWebhookHealth: unexercisedUseCase(),
    getEnrichmentLayerConfig: unexercisedUseCase(),
    updateEnrichmentLayerConfig: unexercisedUseCase(),
    getConfluencePageReport: unexercisedUseCase(),
    retryAccountConnectorSync: unexercisedUseCase(),
    clearAccountConnectorQuarantine: unexercisedUseCase(),
    redeliverAccountParkedEvents: unexercisedUseCase(),
    getLlmUsageSummary: unexercisedUseCase(),
    getLlmTotalCost: unexercisedUseCase(),
    listLlmUsageEntries: unexercisedUseCase(),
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

async function dispatch(
  server: ReturnType<typeof createAccountsServer>["server"],
  url: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  // `headers`/`socket` are only ever consulted by routes this file now also
  // dispatches to (csrf's IP bucket, session-cookie-authenticated routes) —
  // WP1's original shape (bare `{url, method}`) is preserved as the default
  // via these two extra, backward-compatible parameters.
  const req = { url, method, headers, socket: { remoteAddress: "203.0.113.1" } } as unknown as IncomingMessage;
  listener(req, res as unknown as ServerResponse);
  await finished;
  return res;
}

/** A fake `Meter` recording every `Counter` it creates, keyed by name —
 * mirrors auth-handlers.test.ts's own `fakeMeter` (rule-testing rule 4:
 * `Meter` is exactly the port this file fakes at, never a type this module
 * owns). */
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

/** Every session-auth route below needs a resolved session — mirrors
 * member-handlers.test.ts's own `fakeResolvedSession` shape exactly. */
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

const SESSION_COOKIE_HEADER = { cookie: "knowhow_session=tok" };

/** `fakeDeps()` plus all four SSO/OIDC-config use cases present — the
 * precondition `createAccountsServer`'s own `oidcConfigRouteContext` needs
 * before it builds a non-`undefined` context (see accounts-http-server.ts's
 * own `AccountsServerDeps.configureOidc` doc comment: "all four are always
 * present or all four are always absent"). */
function ssoDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  return fakeDeps({
    configureOidc: unexercisedUseCase(),
    updateOidcConfig: unexercisedUseCase(),
    disableOidc: unexercisedUseCase(),
    getOidcConfig: unexercisedUseCase(),
    ...overrides,
  });
}

/** `fakeDeps()` plus the three wiki Confluence-export-config use cases and
 * `confluenceExportIntervalMs` — the precondition `createAccountsServer`'s
 * own `wikiExportRouteContext` needs before it builds a non-`undefined`
 * context (see accounts-http-server.ts's own
 * `AccountsServerDeps.createWikiConfluenceExportConfig` doc comment: "all
 * four are always present or all four are always absent"). Mirrors
 * `ssoDeps()` immediately above exactly. */
function wikiExportDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  return fakeDeps({
    createWikiConfluenceExportConfig: unexercisedUseCase(),
    updateWikiConfluenceExportConfig: unexercisedUseCase(),
    disableWikiConfluenceExportConfig: unexercisedUseCase(),
    confluenceExportIntervalMs: 604_800_000,
    ...overrides,
  });
}

describe("createAccountsServer /health", () => {
  it("answers 200 {status: 'ok'} without touching any use case", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, "/health");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
  });
});

describe("createAccountsServer /ready", () => {
  it("answers 200 {ready: true} by default (no readinessCheck supplied)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, "/ready");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ready: true });
  });

  it("answers 200 when the injected readinessCheck resolves true", async () => {
    const { server } = createAccountsServer(fakeDeps(), { readinessCheck: () => Promise.resolve(true) });

    const res = await dispatch(server, "/ready");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ready: true });
  });

  it("answers 503 when the injected readinessCheck resolves false", async () => {
    const { server } = createAccountsServer(fakeDeps(), { readinessCheck: () => Promise.resolve(false) });

    const res = await dispatch(server, "/ready");

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ ready: false });
  });

  it("answers 503, not a crash, when the injected readinessCheck rejects", async () => {
    const { server } = createAccountsServer(fakeDeps(), { readinessCheck: () => Promise.reject(new Error("db down")) });

    const res = await dispatch(server, "/ready");

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ ready: false });
  });
});

describe("createAccountsServer 404", () => {
  // `/api/accounts/license` used to be this file's example of a not-yet-
  // built route (§3.2 "Stage B") — it is now wired (license-handlers.ts's
  // own test file covers it), so this suite's own example moved to a path
  // that stays genuinely unmapped.
  it("answers every unmapped path with 404 {error: 'not_found'}", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, "/api/accounts/not-a-real-route", "GET");

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("answers an entirely unrelated path with the same 404", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, "/does-not-exist");

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });
});

describe("createAccountsServer unhandled errors", () => {
  it("answers 500 and logs via the outer catch when readinessCheck throws synchronously (escapes /ready's own .catch)", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { server } = createAccountsServer(fakeDeps(), {
      readinessCheck: () => {
        throw new Error("boom — thrown, not rejected");
      },
    });

    const res = await dispatch(server, "/ready");

    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "internal_error" });
    expect(consoleErrorSpy).toHaveBeenCalledWith("accounts: unhandled error handling request", expect.any(Error));
    consoleErrorSpy.mockRestore();
  });

  it("does not log for normal, successfully handled requests", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, "/health");

    expect(res.status).toBe(200);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});

// `close()`'s real-socket behavior (bind, then close, no TCP socket left
// behind) belongs at the integration level once a real transport
// integration test exists for this server (mirrors wiki-http-server
// .integration.test.ts's own "close() actually shuts the underlying HTTP
// server down" test) — rule-testing rule 4/8: this unit suite never binds a
// socket, matching skills-server.test.ts's own "no socket" convention.

function fakeReq(chunks: Buffer[]): IncomingMessage {
  return Readable.from(chunks) as unknown as IncomingMessage;
}

describe("readBoundedJsonBody", () => {
  it("parses a small JSON body", async () => {
    await expect(readBoundedJsonBody(fakeReq([Buffer.from('{"a":1}')]))).resolves.toEqual({ a: 1 });
  });

  it("returns undefined for an empty body", async () => {
    await expect(readBoundedJsonBody(fakeReq([]))).resolves.toBeUndefined();
  });

  it("rejects with PayloadTooLargeError once a single chunk exceeds MAX_BODY_BYTES", async () => {
    const oversized = Buffer.alloc(MAX_BODY_BYTES + 1, "a");

    await expect(readBoundedJsonBody(fakeReq([oversized]))).rejects.toThrow(PayloadTooLargeError);
  });

  it("rejects with PayloadTooLargeError once chunks together exceed MAX_BODY_BYTES", async () => {
    const chunkA = Buffer.alloc(MAX_BODY_BYTES, "a");
    const chunkB = Buffer.from("b");

    await expect(readBoundedJsonBody(fakeReq([chunkA, chunkB]))).rejects.toThrow(PayloadTooLargeError);
  });

  it("accepts a body exactly at MAX_BODY_BYTES", async () => {
    const prefix = Buffer.from('{"a":"');
    const suffix = Buffer.from('"}');
    const padding = Buffer.alloc(MAX_BODY_BYTES - prefix.length - suffix.length, "x");
    const exact = Buffer.concat([prefix, padding, suffix]);
    expect(exact.length).toBe(MAX_BODY_BYTES);

    const parsed = (await readBoundedJsonBody(fakeReq([exact]))) as { a: string };
    expect(parsed.a.length).toBe(padding.length);
  });

  it("propagates malformed JSON as a SyntaxError rather than swallowing it", async () => {
    await expect(readBoundedJsonBody(fakeReq([Buffer.from("{not json")]))).rejects.toThrow(SyntaxError);
  });
});

describe("PayloadTooLargeError", () => {
  it("carries the adapter-scoped message and name this file's own header comment promises", () => {
    const error = new PayloadTooLargeError();

    expect(error.name).toBe("PayloadTooLargeError");
    expect(error.message).toBe(`accounts/adapters/http: request body exceeds MAX_BODY_BYTES (${MAX_BODY_BYTES})`);
  });
});

describe("parsePositiveIntParam", () => {
  it("accepts a plain positive integer", () => {
    expect(parsePositiveIntParam("5")).toBe(5);
    expect(parsePositiveIntParam("100")).toBe(100);
  });

  it("rejects a decimal (regression: Number.parseInt used to truncate '5.9' to 5 and accept it)", () => {
    expect(parsePositiveIntParam("5.9")).toBeNull();
  });

  it("rejects a garbage-suffixed value (regression: Number.parseInt used to truncate '5abc' to 5 and accept it)", () => {
    expect(parsePositiveIntParam("5abc")).toBeNull();
  });

  it("rejects zero and negative values", () => {
    expect(parsePositiveIntParam("0")).toBeNull();
    expect(parsePositiveIntParam("-5")).toBeNull();
  });

  it("rejects a leading zero, whitespace, and the empty string", () => {
    expect(parsePositiveIntParam("05")).toBeNull();
    expect(parsePositiveIntParam(" 5")).toBeNull();
    expect(parsePositiveIntParam("")).toBeNull();
  });
});

describe("sendJson", () => {
  it("always answers with an application/json content-type header", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, "/health");

    expect(res.headers?.["content-type"]).toBe("application/json");
  });
});

describe("createAccountsServer default request shape (defensive req.url/req.method fallback)", () => {
  async function dispatchRaw(server: ReturnType<typeof createAccountsServer>["server"], req: Partial<IncomingMessage>): Promise<FakeResponse> {
    const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
    const res = new FakeResponse();
    const finished = new Promise<void>((resolve) => res.on("finish", resolve));
    listener(req as IncomingMessage, res as unknown as ServerResponse);
    await finished;
    return res;
  }

  it("defaults the method to GET when the transport hands over a request with no method at all", async () => {
    const { server } = createAccountsServer(fakeDeps());

    // /health only ever matches a GET — this can only answer 200 if the
    // missing `req.method` actually defaulted to "GET", not some falsy
    // placeholder that fails every method comparison in the dispatch chain.
    const res = await dispatchRaw(server, { url: "/health", method: undefined });

    expect(res.status).toBe(200);
  });

  it("defaults the pathname to \"/\" when the transport hands over a request with no url at all (still an unmapped route)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatchRaw(server, { url: undefined, method: "GET" });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });
});

describe("createAccountsServer default rate-limiter clock (deps.now seam)", () => {
  it("uses the injected now() clock for the default token buckets, not the wall clock", async () => {
    let now = 0;
    const { server } = createAccountsServer(fakeDeps({ now: () => now }));

    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, "/api/accounts/csrf");
      expect(res.status).toBe(200);
    }
    const exhausted = await dispatch(server, "/api/accounts/csrf");
    expect(exhausted.status).toBe(429);

    // Jump the injected clock far into the future — AUTH_IP_LIMIT refills
    // 0.2 tokens/sec, so ~1,000,000 simulated seconds is far more than
    // enough to refill the bucket to capacity. This can only produce 200 if
    // the default bucket is actually reading `deps.now()` rather than the
    // real wall clock: real elapsed wall-clock time across this synchronous
    // test is nowhere near that.
    now = 1_000_000;
    const afterJump = await dispatch(server, "/api/accounts/csrf");
    expect(afterJump.status).toBe(200);
  });

  it("falls back to a working real-time clock when deps.now is not supplied (not a broken/no-op clock)", async () => {
    const { server } = createAccountsServer(fakeDeps());

    for (let i = 0; i < 10; i++) {
      const res = await dispatch(server, "/api/accounts/csrf");
      expect(res.status).toBe(200);
    }
    const exhausted = await dispatch(server, "/api/accounts/csrf");
    expect(exhausted.status).toBe(429);
  });
});

describe("createAccountsServer route-context wiring — shared rate-limit-rejections counter", () => {
  // Each of these three routes' own metrics field is built independently in
  // createAccountsServer (one object literal per route context) — a 429 on
  // any one of them must increment the SAME `meter.createCounter(...)`
  // instance every other route uses (D13), not silently drop it.
  it("increments the shared counter when POST /api/accounts/members/invite is tenant-rate-limited", async () => {
    const meter = fakeMeter();
    const deps = fakeDeps({
      meter,
      resolveSession: fakeResolvedSession(),
      rateLimiters: { inviteTenant: { tryConsume: () => false } },
    });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, "/api/accounts/members/invite", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "members/invite" });
  });

  it("increments the shared counter when POST /api/accounts/api-keys is tenant-rate-limited", async () => {
    const meter = fakeMeter();
    const deps = fakeDeps({
      meter,
      resolveSession: fakeResolvedSession(),
      rateLimiters: { apiKeyIssueTenant: { tryConsume: () => false } },
    });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, "/api/accounts/api-keys", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "api-keys" });
  });

  it("increments the shared counter when POST /api/accounts/oidc-config is tenant-rate-limited", async () => {
    const meter = fakeMeter();
    const deps = ssoDeps({
      meter,
      resolveSession: fakeResolvedSession(),
      rateLimiters: { oidcConfigTenant: { tryConsume: () => false } },
    });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, "/api/accounts/oidc-config", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "oidc-config" });
  });
});

describe("createAccountsServer routing — exact-path routes reject an unexpected method", () => {
  const cases = [
    { name: "GET /health", path: "/health" },
    { name: "GET /ready", path: "/ready" },
    { name: "GET /api/accounts/csrf", path: "/api/accounts/csrf" },
    { name: "POST /api/accounts/register", path: "/api/accounts/register" },
    { name: "POST /api/accounts/login", path: "/api/accounts/login" },
    { name: "POST /api/accounts/logout", path: "/api/accounts/logout" },
    { name: "GET /api/accounts/session", path: "/api/accounts/session" },
    { name: "POST /api/accounts/invitations/accept", path: "/api/accounts/invitations/accept" },
    { name: "POST /api/accounts/password-reset/request", path: "/api/accounts/password-reset/request" },
    { name: "POST /api/accounts/password-reset/confirm", path: "/api/accounts/password-reset/confirm" },
    { name: "GET /api/accounts/members", path: "/api/accounts/members" },
    { name: "POST /api/accounts/members/invite", path: "/api/accounts/members/invite" },
    { name: "GET /api/accounts/api-keys", path: "/api/accounts/api-keys" },
    { name: "POST /api/accounts/api-keys", path: "/api/accounts/api-keys" },
    { name: "GET /api/accounts/license", path: "/api/accounts/license" },
    { name: "POST /api/accounts/webhook-containers", path: "/api/accounts/webhook-containers" },
    { name: "POST /api/accounts/webhook-tokens", path: "/api/accounts/webhook-tokens" },
    { name: "GET /api/accounts/webhook-tokens", path: "/api/accounts/webhook-tokens" },
    { name: "GET /api/accounts/conflicts", path: "/api/accounts/conflicts" },
    { name: "GET /api/accounts/connectors/health", path: "/api/accounts/connectors/health" },
    { name: "GET /api/accounts/connectors/webhook-health", path: "/api/accounts/connectors/webhook-health" },
  ];

  it.each(cases)("$name: TRACE on the exact same path falls through to 404, not the route's own handler", async ({ path }) => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, path, "TRACE");

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });
});

// A dedicated block for the three SSO login-flow routes: unlike every other
// exact-path route above, `handleLoginMethod`/`handleStartOidc`/
// `handleSsoCallback` each 404 INTERNALLY (auth-handlers.ts's own doc
// comment) whenever their own SSO deps are absent — which is exactly
// `fakeDeps()`'s baseline. Reusing the generic "TRACE -> 404" case above
// against that baseline would therefore pass for the WRONG reason (the
// handler's own not-wired 404, not the dispatch's method check), masking a
// real routing mutant. Wiring the SSO deps here means a wrongly-routed TRACE
// request reaches real handler logic and answers something other than 404
// (400 invalid_argument, in every one of these three), making this a real
// test of the dispatch condition.
describe("createAccountsServer routing — SSO login-flow routes (wired)", () => {
  function loginFlowDeps(): AccountsServerDeps {
    return fakeDeps({
      resolveLoginMethod: unexercisedUseCase(),
      completeOidcLogin: { ...unexercisedUseCase(), abandon: vi.fn() },
      oidcRedirectUri: "https://example.com/api/accounts/sso/callback",
    });
  }

  const cases = [
    { name: "GET /api/accounts/login-method", path: "/api/accounts/login-method" },
    { name: "POST /api/accounts/sso/start", path: "/api/accounts/sso/start" },
    { name: "GET /api/accounts/sso/callback", path: "/api/accounts/sso/callback" },
  ];

  it.each(cases)("$name: TRACE on the exact same path falls through to 404, not the route's own handler", async ({ path }) => {
    const { server } = createAccountsServer(loginFlowDeps());

    const res = await dispatch(server, path, "TRACE");

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });
});

describe("createAccountsServer routing — parameterized (regex) routes", () => {
  const cases = [
    { name: "PATCH /members/{id}/role", method: "PATCH", path: "/api/accounts/members/user-1/role" },
    { name: "DELETE /members/{id}", method: "DELETE", path: "/api/accounts/members/user-1" },
    { name: "DELETE /invitations/{id}", method: "DELETE", path: "/api/accounts/invitations/inv-1" },
    { name: "DELETE /api-keys/{id}", method: "DELETE", path: "/api/accounts/api-keys/key-1" },
    { name: "PUT /webhook-containers/{id}", method: "PUT", path: "/api/accounts/webhook-containers/wc-1" },
    { name: "POST /webhook-containers/{id}/disable", method: "POST", path: "/api/accounts/webhook-containers/wc-1/disable" },
    { name: "DELETE /webhook-tokens/{id}", method: "DELETE", path: "/api/accounts/webhook-tokens/tok-1" },
    { name: "GET /webhook-containers/{id}/health", method: "GET", path: "/api/accounts/webhook-containers/wc-1/health" },
    { name: "POST /conflicts/{id}/dismiss", method: "POST", path: "/api/accounts/conflicts/c-1/dismiss" },
    { name: "POST /conflicts/{id}/revert", method: "POST", path: "/api/accounts/conflicts/c-1/revert" },
    { name: "POST /connectors/{a}/{b}/retry", method: "POST", path: "/api/accounts/connectors/inst-1/cont-1/retry" },
    { name: "POST /connectors/{a}/{b}/clear-quarantine", method: "POST", path: "/api/accounts/connectors/inst-1/cont-1/clear-quarantine" },
    { name: "POST /webhook-containers/{id}/redeliver", method: "POST", path: "/api/accounts/webhook-containers/wc-1/redeliver" },
  ];

  it.each(cases)("$name: an unexpected method on the exact same path answers 404", async ({ path }) => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, path, "TRACE");

    expect(res.status).toBe(404);
  });

  it.each(cases)("$name: an extra trailing path segment answers 404 (regex must be end-anchored)", async ({ method, path }) => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, `${path}/unexpected-extra`, method);

    expect(res.status).toBe(404);
  });

  it.each(cases)("$name: an unexpected path prefix answers 404 (regex must be start-anchored)", async ({ method, path }) => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, `/unexpected-prefix${path}`, method);

    expect(res.status).toBe(404);
  });
});

describe("createAccountsServer routing — OIDC-config routes (SSO wired)", () => {
  const cases = [
    { name: "GET /oidc-config", path: "/api/accounts/oidc-config", method: "GET" },
    { name: "PUT /oidc-config", path: "/api/accounts/oidc-config", method: "PUT" },
    { name: "POST /oidc-config/disable", path: "/api/accounts/oidc-config/disable", method: "POST" },
  ];

  it.each(cases)("$name: an unexpected method on the exact same path still answers 404", async ({ path }) => {
    const { server } = createAccountsServer(ssoDeps());

    const res = await dispatch(server, path, "TRACE");

    expect(res.status).toBe(404);
  });

  it.each(cases)("$name: an unexpected path with the correct method still answers 404", async ({ path, method }) => {
    const { server } = createAccountsServer(ssoDeps());

    const res = await dispatch(server, `${path}-nope`, method);

    expect(res.status).toBe(404);
  });
});

describe("createAccountsServer OIDC-config context — requires ALL four use cases", () => {
  it("answers 404 for GET /oidc-config when only configureOidc is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({ updateOidcConfig: unexercisedUseCase(), disableOidc: unexercisedUseCase(), getOidcConfig: unexercisedUseCase() }),
    );

    const res = await dispatch(server, "/api/accounts/oidc-config", "GET");

    expect(res.status).toBe(404);
  });

  it("answers 404 for GET /oidc-config when only updateOidcConfig is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({ configureOidc: unexercisedUseCase(), disableOidc: unexercisedUseCase(), getOidcConfig: unexercisedUseCase() }),
    );

    const res = await dispatch(server, "/api/accounts/oidc-config", "GET");

    expect(res.status).toBe(404);
  });

  it("answers 404 for GET /oidc-config when only disableOidc is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({ configureOidc: unexercisedUseCase(), updateOidcConfig: unexercisedUseCase(), getOidcConfig: unexercisedUseCase() }),
    );

    const res = await dispatch(server, "/api/accounts/oidc-config", "GET");

    expect(res.status).toBe(404);
  });

  it("answers 404 for GET /oidc-config when only getOidcConfig is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({ configureOidc: unexercisedUseCase(), updateOidcConfig: unexercisedUseCase(), disableOidc: unexercisedUseCase() }),
    );

    const res = await dispatch(server, "/api/accounts/oidc-config", "GET");

    expect(res.status).toBe(404);
  });

  it("wires the real handler (not 404) once all four are present", async () => {
    const { server } = createAccountsServer(ssoDeps());

    const res = await dispatch(server, "/api/accounts/oidc-config", "GET");

    expect(res.status).not.toBe(404);
  });
});

// docs/plans/plan-complete-wiki.md Phase 4's three wiki Confluence-export-
// config management-plane routes — closes the gap an independent audit
// found: `handleCreateWikiConfluenceExportConfig`/`handleUpdateWikiConfluenceExportConfig`/
// `handleDisableWikiConfluenceExportConfig` (wiki-export-handlers.ts) were
// fully implemented and unit-tested one layer lower (that file's own
// fake-req/fake-response harness) but never wired into this dispatch table.
// Mirrors the OIDC-config blocks immediately above exactly — same
// undefined-context-until-all-fields-present shape, same absent-by-default
// baseline (`fakeDeps()` never includes these three fields, unlike
// `ssoDeps()`'s SSO quartet, so every OTHER test in this file already
// proves these routes 404 when the feature isn't wired).
describe("createAccountsServer routing — wiki Confluence-export-config routes (feature wired)", () => {
  const cases = [
    { name: "POST /wiki/confluence-export-config", path: "/api/accounts/wiki/confluence-export-config", method: "POST" },
    { name: "PUT /wiki/confluence-export-config", path: "/api/accounts/wiki/confluence-export-config", method: "PUT" },
    { name: "POST /wiki/confluence-export-config/disable", path: "/api/accounts/wiki/confluence-export-config/disable", method: "POST" },
  ];

  it.each(cases)("$name: an unexpected method on the exact same path still answers 404", async ({ path }) => {
    const { server } = createAccountsServer(wikiExportDeps());

    const res = await dispatch(server, path, "TRACE", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(404);
  });

  it.each(cases)("$name: an unexpected path with the correct method still answers 404", async ({ path, method }) => {
    const { server } = createAccountsServer(wikiExportDeps());

    const res = await dispatch(server, `${path}-nope`, method, SESSION_COOKIE_HEADER);

    expect(res.status).toBe(404);
  });
});

describe("createAccountsServer wiki Confluence-export-config context — requires all four fields", () => {
  it("answers 404 for POST /wiki/confluence-export-config when only createWikiConfluenceExportConfig is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({
        updateWikiConfluenceExportConfig: unexercisedUseCase(),
        disableWikiConfluenceExportConfig: unexercisedUseCase(),
        confluenceExportIntervalMs: 604_800_000,
      }),
    );

    const res = await dispatch(server, "/api/accounts/wiki/confluence-export-config", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(404);
  });

  it("answers 404 for POST /wiki/confluence-export-config when only updateWikiConfluenceExportConfig is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({
        createWikiConfluenceExportConfig: unexercisedUseCase(),
        disableWikiConfluenceExportConfig: unexercisedUseCase(),
        confluenceExportIntervalMs: 604_800_000,
      }),
    );

    const res = await dispatch(server, "/api/accounts/wiki/confluence-export-config", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(404);
  });

  it("answers 404 for POST /wiki/confluence-export-config when only disableWikiConfluenceExportConfig is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({
        createWikiConfluenceExportConfig: unexercisedUseCase(),
        updateWikiConfluenceExportConfig: unexercisedUseCase(),
        confluenceExportIntervalMs: 604_800_000,
      }),
    );

    const res = await dispatch(server, "/api/accounts/wiki/confluence-export-config", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(404);
  });

  it("answers 404 for POST /wiki/confluence-export-config when only confluenceExportIntervalMs is missing", async () => {
    const { server } = createAccountsServer(
      fakeDeps({
        createWikiConfluenceExportConfig: unexercisedUseCase(),
        updateWikiConfluenceExportConfig: unexercisedUseCase(),
        disableWikiConfluenceExportConfig: unexercisedUseCase(),
      }),
    );

    const res = await dispatch(server, "/api/accounts/wiki/confluence-export-config", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).toBe(404);
  });

  it("wires the real handler (not 404) once all four are present", async () => {
    const { server } = createAccountsServer(wikiExportDeps());

    const res = await dispatch(server, "/api/accounts/wiki/confluence-export-config", "POST", SESSION_COOKIE_HEADER);

    expect(res.status).not.toBe(404);
  });
});

