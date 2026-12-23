// Driven through the real `createAccountsServer` dispatch (fake use cases,
// no TCP socket) — mirrors webhook-handlers.test.ts's own harness and
// rationale: the routing/session-auth/404-when-unwired wiring under test
// lives partly in accounts-http-server.ts's dispatch and partly in
// oidc-handlers.ts's route functions, so exercising them together through
// one real server is what actually proves the wiring.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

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
    // Present by default (like every other field above) so a test
    // overriding only ONE of the four still gets a fully-wired
    // `oidcConfigRouteContext` — accounts-http-server.ts requires all four
    // together before wiring any of the four routes (mirrors how they are
    // ALWAYS constructed together in main.ts's own `if
    // (accountsConfig.ssoEnabled)` sub-gate). The dedicated "404 when SSO
    // isn't wired" describe block below uses `fakeDepsWithoutOidc()`
    // instead of this function, to genuinely omit all four.
    configureOidc: unexercisedUseCase("configureOidc"),
    updateOidcConfig: unexercisedUseCase("updateOidcConfig"),
    disableOidc: unexercisedUseCase("disableOidc"),
    getOidcConfig: unexercisedUseCase("getOidcConfig"),
    publicSignupEnabled: true,
    getInstallStatus: { execute: async () => ({ claimed: false }) },
    sessionTtlMs: 3_600_000,
    trustedProxyHops: 1,
    ...overrides,
  };
}

/** For the "404 when SSO isn't wired" cases only — genuinely omits all four
 * OIDC-config fields (never present, never `unexercisedUseCase`), matching
 * how main.ts leaves them `undefined` entirely when `ssoEnabled` is false
 * rather than wiring stub instances. */
function fakeDepsWithoutOidc(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  const deps = fakeDeps(overrides);
  return {
    ...deps,
    configureOidc: undefined,
    updateOidcConfig: undefined,
    disableOidc: undefined,
    getOidcConfig: undefined,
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
  /** Pre-serialized (possibly oversized or malformed) body bytes — bypasses
   * `JSON.stringify(body)` so a test can exercise `readBoundedJsonBody`'s
   * own failure modes (413 over MAX_BODY_BYTES, 400 on unparseable JSON). */
  rawBody?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const chunks = opts.rawBody !== undefined ? [Buffer.from(opts.rawBody)] : opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
  const stream = Readable.from(chunks);
  return Object.assign(stream, {
    url: opts.url,
    method: opts.method ?? "GET",
    headers: opts.headers ?? {},
    socket: { remoteAddress: "203.0.113.1" },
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

/** A fake `Meter` recording every `Counter` it creates, keyed by name, so a
 * test can assert on `.add` calls without a real OTel SDK (rule-testing
 * rule 4 — fakes/mocks only at ports; `Meter` is exactly that port here).
 * Mirrors webhook-handlers.test.ts's own `fakeMeter`. */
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

const STORED_CONFIG = {
  id: "oidc-1",
  tenantId: "tenant-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active" as const,
  hasBeenUsedSuccessfully: false,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-10T00:00:00.000Z",
};

/** The wire DTO `toOidcConfigDto` produces from {@link STORED_CONFIG} — NO
 * `tenantId` (never caller-supplied, redundant with the session it was
 * resolved from — same convention as every other DTO in contract.ts). */
const STORED_CONFIG_DTO = {
  id: "oidc-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active" as const,
  hasBeenUsedSuccessfully: false,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-10T00:00:00.000Z",
};

const CONFIGURE_BODY = {
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  clientSecret: "s3cr3t",
  allowedEmailDomain: "acme.com",
};

// --- 404 when SSO isn't wired (spec-sso.md "Compatibility & rollout") ------

describe("oidc-config routes — 404 when ACCOUNTS_SSO_ENABLED is off (deps omitted)", () => {
  it.each([
    { method: "GET", url: "/api/accounts/oidc-config" },
    { method: "POST", url: "/api/accounts/oidc-config" },
    { method: "PUT", url: "/api/accounts/oidc-config" },
    { method: "POST", url: "/api/accounts/oidc-config/disable" },
  ])("$method $url returns 404, never 500, when the four OIDC use cases are absent from deps", async ({ method, url }) => {
    const { server } = createAccountsServer(fakeDepsWithoutOidc({ resolveSession: fakeResolvedSession() }));

    const res = await dispatch(server, { url, method, headers: SESSION_COOKIE_HEADER, body: method === "GET" ? undefined : CONFIGURE_BODY });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });
});

// --- GET /api/accounts/oidc-config ------------------------------------------

describe("GET /api/accounts/oidc-config", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps({ getOidcConfig: unexercisedUseCase("getOidcConfig") }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "GET" });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("returns { oidcConfig: null } when the tenant has never configured OIDC", async () => {
    const getOidcConfig = { execute: vi.fn().mockResolvedValue(null) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), getOidcConfig }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ oidcConfig: null });
  });

  it("returns the callback URL from server config, even before any config exists", async () => {
    const getOidcConfig = { execute: vi.fn().mockResolvedValue(null) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession(), getOidcConfig, oidcRedirectUri: "https://kh.example.com/api/accounts/sso/callback" }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(JSON.parse(res.body)).toEqual({ oidcConfig: null, redirectUri: "https://kh.example.com/api/accounts/sso/callback" });
  });

  it("returns the config DTO — with NO field capable of holding the client secret — and passes actingRole/tenantId from the session", async () => {
    const getOidcConfig = { execute: vi.fn().mockResolvedValue(STORED_CONFIG) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-7", role: "member" }), getOidcConfig }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(getOidcConfig.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { oidcConfig: Record<string, unknown> };
    expect(parsed.oidcConfig).not.toHaveProperty("clientSecret");
    expect(parsed.oidcConfig).not.toHaveProperty("clientSecretCiphertext");
    expect(parsed.oidcConfig).toEqual({
      id: "oidc-1",
      issuer: "https://idp.example.com",
      clientId: "client-abc",
      allowedEmailDomain: "acme.com",
      ssoEnforced: false,
      status: "active",
      hasBeenUsedSuccessfully: false,
      createdAt: "2026-08-10T00:00:00.000Z",
      updatedAt: "2026-08-10T00:00:00.000Z",
    });
  });

  it("returns 503 (not 500), logging the route name, when getOidcConfig rejects unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const getOidcConfig = { execute: vi.fn().mockRejectedValue(new Error("db unreachable")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), getOidcConfig }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "GET", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: oidc-config failed — use case rejected", expect.any(Error));
    errorSpy.mockRestore();
  });
});

// --- requireSession — resolveSession itself rejects with something other ----
// than an AccountsAuthError (distinct from the "no session cookie"/"session
// invalid" 401 cases below, which resolveAuthenticatedSession maps to
// AccountsAuthError itself). Exercises requireSession's fallback branch
// (oidc-handlers.ts) that maps any OTHER rejection through
// respondForUseCaseError instead of a blanket 401 — and pins the per-route
// "oidc-config" label passed at each of the four call sites.
describe("requireSession — resolveSession rejects with a non-AccountsAuthError", () => {
  it.each([
    { label: "GET /api/accounts/oidc-config", method: "GET", url: "/api/accounts/oidc-config" },
    { label: "POST /api/accounts/oidc-config", method: "POST", url: "/api/accounts/oidc-config" },
    { label: "PUT /api/accounts/oidc-config", method: "PUT", url: "/api/accounts/oidc-config" },
    { label: "POST /api/accounts/oidc-config/disable", method: "POST", url: "/api/accounts/oidc-config/disable" },
  ])("$label: returns 503 (not 401), logging the route name, when resolveSession itself rejects", async ({ method, url }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("resolve boom")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession }));

    const res = await dispatch(server, { url, method, headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: oidc-config failed — use case rejected", expect.any(Error));
    errorSpy.mockRestore();
  });

  // POST/PUT read `session.tenantId` (building the rate-limit key) directly
  // after this guard, with NO surrounding try/catch — unlike GET/disable,
  // which read `session.role`/`session.tenantId` inside their own try block.
  // If the guard ever failed to return once `session` really is `undefined`,
  // that access would throw synchronously as an unhandled rejection (the
  // request listener never awaits the handler), invisible to a bare
  // `res.status` assertion since `res` was already written to inside
  // requireSession's own catch. Draining the microtask/macrotask queue after
  // dispatch lets any such fire-and-forget crash surface here instead.
  it.each([
    { label: "POST /api/accounts/oidc-config", method: "POST", url: "/api/accounts/oidc-config" },
    { label: "PUT /api/accounts/oidc-config", method: "PUT", url: "/api/accounts/oidc-config" },
  ])("$label: never continues past the session guard (no unhandled rejection) once resolveSession rejects", async ({ method, url }) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const resolveSession = { execute: vi.fn().mockRejectedValue(new Error("resolve boom")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession }));

    await dispatch(server, { url, method, headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });
    // Deterministically drain pending microtasks/macrotasks (not a timed
    // sleep) so a fire-and-forget crash from continuing past the guard
    // would already have surfaced as an unhandledRejection.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).not.toHaveBeenCalled();
    process.off("unhandledRejection", unhandled);
    errorSpy.mockRestore();
  });
});

// --- POST /api/accounts/oidc-config -----------------------------------------

describe("POST /api/accounts/oidc-config", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps({ configureOidc: unexercisedUseCase("configureOidc") }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", body: CONFIGURE_BODY });

    expect(res.status).toBe(401);
  });

  it("returns 400 invalid_argument for a body missing a required field", async () => {
    const configureOidc = unexercisedUseCase("configureOidc");
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), configureOidc }));

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { issuer: "https://idp.example.com" }, // missing clientId/clientSecret/allowedEmailDomain
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("R6: maps ForbiddenError (member acting on manage OidcConfig) to 403", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ForbiddenError } = await import("../../domain/errors.js");
    const configureOidc = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "OidcConfig")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession({ role: "member" }), configureOidc }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
    // A mapped, expected (non-503) rejection is not a use-case-layer
    // surprise — respondForUseCaseError only logs the 503/unavailable case.
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, without calling ConfigureOidc.execute()", async () => {
    const configureOidc = unexercisedUseCase("configureOidc");
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), configureOidc }));

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ ...CONFIGURE_BODY, issuer: `https://idp.example.com/${"x".repeat(MAX_BODY_BYTES + 1_000)}` }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
  });

  it("R4: maps OidcDiscoveryError to 400 discovery_failed, naming the issuer field", async () => {
    const { OidcDiscoveryError } = await import("../../domain/errors.js");
    const configureOidc = { execute: vi.fn().mockRejectedValue(new OidcDiscoveryError("https://idp.example.com", "unreachable")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), configureOidc }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "discovery_failed", field: "issuer" });
  });

  it("R3: maps OidcConfigAlreadyExistsError to 409", async () => {
    const { OidcConfigAlreadyExistsError } = await import("../../domain/errors.js");
    const configureOidc = { execute: vi.fn().mockRejectedValue(new OidcConfigAlreadyExistsError("tenant-1")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), configureOidc }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "already_exists" });
  });

  it.each([
    ["OidcDomainTakenError", 409, { error: "domain_taken", field: "allowedEmailDomain" }],
    ["ValidationError", 400, { error: "invalid_argument", field: "allowedEmailDomain" }],
  ])("maps a refused domain claim (%s) to %i and logs who tried", async (kind, status, body) => {
    const errors = await import("../../domain/errors.js");
    const error = kind === "ValidationError" ? new errors.ValidationError("allowedEmailDomain", "public") : new errors.OidcDomainTakenError("acme.com");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const configureOidc = { execute: vi.fn().mockRejectedValue(error) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ userId: "user-1", tenantId: "tenant-1", role: "admin" }), configureOidc }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(status);
    expect(JSON.parse(res.body)).toEqual(body);
    expect(warnSpy).toHaveBeenCalledWith("accounts: OIDC domain claim refused", { userId: "user-1", tenantId: "tenant-1", domain: "acme.com" });
    warnSpy.mockRestore();
  });

  it("returns 503 (not 500) when the use case rejects unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const configureOidc = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), configureOidc }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    // The genuinely-unexpected (503) case IS logged — the counterpart to the
    // R6/forbidden test above asserting a mapped error is NOT logged.
    expect(errorSpy).toHaveBeenCalledWith("accounts: oidc-config failed — use case rejected", expect.any(Error));
    errorSpy.mockRestore();
  });

  it("calls ConfigureOidc with actingRole/tenantId from the session and the body fields, returning 201 with the config DTO", async () => {
    const configureOidc = { execute: vi.fn().mockResolvedValue(STORED_CONFIG) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-1", role: "admin" }), configureOidc }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(configureOidc.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      issuer: "https://idp.example.com",
      clientId: "client-abc",
      clientSecret: "s3cr3t",
      allowedEmailDomain: "acme.com",
    });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ oidcConfig: STORED_CONFIG_DTO });
  });

  // Security review — "Audit trail for a security-sensitive setting":
  // structured console.info records the resolved admin userId (from the
  // session `resolveSession` returns), never a caller-claimed identity —
  // asserted directly rather than only inferred from the source, and
  // pinned to this file (oidc-handlers.ts), not configure-oidc.ts, since
  // that's where the log call actually lives.
  it("logs the resolved session's userId (not a caller-claimed one) on a successful configure", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const configureOidc = { execute: vi.fn().mockResolvedValue(STORED_CONFIG) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ userId: "user-resolved", tenantId: "tenant-1", role: "admin" }), configureOidc }),
    );

    await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "POST",
      headers: { ...SESSION_COOKIE_HEADER, "x-user-id": "user-claimed-by-attacker" },
      body: CONFIGURE_BODY,
    });

    expect(infoSpy).toHaveBeenCalledWith("accounts: OIDC configured", expect.objectContaining({ userId: "user-resolved", tenantId: "tenant-1" }));
    infoSpy.mockRestore();
  });

  // plan-sso-delivery.md Phase 4 Tests — "a unit test that ConfigureOidc/
  // UpdateOidcConfig are actually gated by OIDC_CONFIG_TENANT_LIMIT and
  // reject after its configured threshold (Phase 2's rate limiter,
  // otherwise wired but unverified)."
  it("returns 429 rate_limited, without calling ConfigureOidc.execute(), when OIDC_CONFIG_TENANT_LIMIT is exhausted", async () => {
    const configureOidc = unexercisedUseCase("configureOidc");
    const exhaustedLimiter = { tryConsume: () => false };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession(), configureOidc, rateLimiters: { oidcConfigTenant: exhaustedLimiter } }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toEqual({ error: "rate_limited" });
  });

  it("increments the rate-limit-rejections counter and warns with the tenant-scoped key on a 429", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const configureOidc = unexercisedUseCase("configureOidc");
    const exhaustedLimiter = { tryConsume: () => false };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-9" }), configureOidc, rateLimiters: { oidcConfigTenant: exhaustedLimiter }, meter }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "POST", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "oidc-config" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "oidc-config", key: "tenant:tenant-9" });
    consoleWarnSpy.mockRestore();
  });
});

// --- PUT /api/accounts/oidc-config -------------------------------------------

describe("PUT /api/accounts/oidc-config", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps({ updateOidcConfig: unexercisedUseCase("updateOidcConfig") }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", body: CONFIGURE_BODY });

    expect(res.status).toBe(401);
  });

  it("R3: maps OidcConfigNotFoundError to 404 (nothing to update yet)", async () => {
    const { OidcConfigNotFoundError } = await import("../../domain/errors.js");
    const updateOidcConfig = { execute: vi.fn().mockRejectedValue(new OidcConfigNotFoundError("tenant-1")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("returns 400 invalid_argument for a body missing a required field, without calling UpdateOidcConfig.execute()", async () => {
    const updateOidcConfig = unexercisedUseCase("updateOidcConfig");
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig }));

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { issuer: "https://idp.example.com" }, // missing clientId/clientSecret/allowedEmailDomain
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("returns 400 invalid_argument for a malformed (non-JSON) body, without calling UpdateOidcConfig.execute()", async () => {
    const updateOidcConfig = unexercisedUseCase("updateOidcConfig");
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig }));

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      rawBody: "{not valid json",
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  // Distinct from the malformed-JSON case above: PUT's own "failure" in
  // parsed branch (oidc-handlers.ts) must be taken for a 413 too, not just
  // 400 — a mutant that skips the branch would fall through to schema
  // validation of an `undefined` body, which also 400s, coincidentally
  // masking the skip. A 413 falls through to a DIFFERENT (400) status,
  // which this test can actually distinguish.
  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, without calling UpdateOidcConfig.execute()", async () => {
    const updateOidcConfig = unexercisedUseCase("updateOidcConfig");
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig }));

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ ...CONFIGURE_BODY, issuer: `https://idp.example.com/${"x".repeat(MAX_BODY_BYTES + 1_000)}` }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
  });

  it("returns 503 (not 500), logging the route name, when the use case rejects unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const updateOidcConfig = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: oidc-config failed — use case rejected", expect.any(Error));
    errorSpy.mockRestore();
  });

  it("calls UpdateOidcConfig with actingRole/tenantId from the session and the body fields, returning 200 with the config DTO", async () => {
    const updateOidcConfig = { execute: vi.fn().mockResolvedValue(STORED_CONFIG) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-1", role: "admin" }), updateOidcConfig }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(updateOidcConfig.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-1",
      issuer: "https://idp.example.com",
      clientId: "client-abc",
      clientSecret: "s3cr3t",
      allowedEmailDomain: "acme.com",
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ oidcConfig: STORED_CONFIG_DTO });
  });

  it("logs the resolved session's userId (not a caller-claimed one) on a successful update", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const updateOidcConfig = { execute: vi.fn().mockResolvedValue(STORED_CONFIG) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ userId: "user-resolved", tenantId: "tenant-1", role: "admin" }), updateOidcConfig }),
    );

    await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(infoSpy).toHaveBeenCalledWith(
      "accounts: OIDC config updated",
      expect.objectContaining({ userId: "user-resolved", tenantId: "tenant-1" }),
    );
    infoSpy.mockRestore();
  });

  it("returns 429 rate_limited, without calling UpdateOidcConfig.execute(), when OIDC_CONFIG_TENANT_LIMIT is exhausted", async () => {
    const updateOidcConfig = unexercisedUseCase("updateOidcConfig");
    const exhaustedLimiter = { tryConsume: () => false };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig, rateLimiters: { oidcConfigTenant: exhaustedLimiter } }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toEqual({ error: "rate_limited" });
  });

  it("increments the rate-limit-rejections counter and warns with the tenant-scoped key on a 429", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const updateOidcConfig = unexercisedUseCase("updateOidcConfig");
    const exhaustedLimiter = { tryConsume: () => false };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-9" }), updateOidcConfig, rateLimiters: { oidcConfigTenant: exhaustedLimiter }, meter }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config", method: "PUT", headers: SESSION_COOKIE_HEADER, body: CONFIGURE_BODY });

    expect(res.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "oidc-config" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "oidc-config", key: "tenant:tenant-9" });
    consoleWarnSpy.mockRestore();
  });

  // plan-sso-delivery.md Phase 5 — `ssoEnforced` is the one OPTIONAL field on
  // this route's request body; the first phase where R11's guard is
  // genuinely exercisable end to end (hasBeenUsedSuccessfully can only turn
  // true via a completed login round trip).
  it.each([true, false])("passes an explicit ssoEnforced:%s through to UpdateOidcConfig.execute()", async (ssoEnforced) => {
    const updateOidcConfig = { execute: vi.fn().mockResolvedValue(STORED_CONFIG) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-1", role: "admin" }), updateOidcConfig }),
    );

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { ...CONFIGURE_BODY, ssoEnforced },
    });

    expect(res.status).toBe(200);
    expect(updateOidcConfig.execute).toHaveBeenCalledWith(expect.objectContaining({ ssoEnforced }));
  });

  it("R11: propagates SsoEnforcementNotAllowedError as a typed 400 when the guard rejects", async () => {
    const { SsoEnforcementNotAllowedError } = await import("../../domain/errors.js");
    const updateOidcConfig = { execute: vi.fn().mockRejectedValue(new SsoEnforcementNotAllowedError("tenant-1")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), updateOidcConfig }));

    const res = await dispatch(server, {
      url: "/api/accounts/oidc-config",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { ...CONFIGURE_BODY, ssoEnforced: true },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "sso_enforcement_not_allowed", field: "ssoEnforced" });
  });
});

// --- POST /api/accounts/oidc-config/disable ----------------------------------

describe("POST /api/accounts/oidc-config/disable", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps({ disableOidc: unexercisedUseCase("disableOidc") }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config/disable", method: "POST" });

    expect(res.status).toBe(401);
  });

  it("R13: maps OidcConfigNotFoundError to 404", async () => {
    const { OidcConfigNotFoundError } = await import("../../domain/errors.js");
    const disableOidc = { execute: vi.fn().mockRejectedValue(new OidcConfigNotFoundError("tenant-1")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), disableOidc }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config/disable", method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(404);
  });

  it("calls DisableOidc with actingRole/tenantId from the session and returns 204 with no body", async () => {
    const disableOidc = { execute: vi.fn().mockResolvedValue(undefined) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ tenantId: "tenant-1", role: "admin" }), disableOidc }),
    );

    const res = await dispatch(server, { url: "/api/accounts/oidc-config/disable", method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(disableOidc.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1" });
    expect(res.status).toBe(204);
    expect(res.body).toBe("");
  });

  it("logs the resolved session's userId (not a caller-claimed one) on a successful disable", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const disableOidc = { execute: vi.fn().mockResolvedValue(undefined) };
    const { server } = createAccountsServer(
      fakeDeps({ resolveSession: fakeResolvedSession({ userId: "user-resolved", tenantId: "tenant-1", role: "admin" }), disableOidc }),
    );

    await dispatch(server, { url: "/api/accounts/oidc-config/disable", method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(infoSpy).toHaveBeenCalledWith(
      "accounts: OIDC config disabled",
      expect.objectContaining({ userId: "user-resolved", tenantId: "tenant-1" }),
    );
    infoSpy.mockRestore();
  });

  it("returns 503 (not 500), logging the route name, when the use case rejects unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const disableOidc = { execute: vi.fn().mockRejectedValue(new Error("connection terminated")) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession: fakeResolvedSession(), disableOidc }));

    const res = await dispatch(server, { url: "/api/accounts/oidc-config/disable", method: "POST", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: oidc-config failed — use case rejected", expect.any(Error));
    errorSpy.mockRestore();
  });
});
