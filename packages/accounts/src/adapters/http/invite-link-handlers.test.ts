// docs/plans/plan-first-run.md Phase 3's HTTP unit tests, driven through the
// real `createAccountsServer` dispatch with fake use cases (same harness shape
// as member-handlers.test.ts): routing, CSRF, rate limits and status mapping.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { EmailAlreadyInUseError, ForbiddenError, SsoUnavailableError, ValidationError } from "../../domain/errors.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "./csrf.js";
import type { InviteLinkUseCases } from "./invite-link-handlers.js";
import { SESSION_COOKIE_NAME } from "./session-cookie.js";

function useCases(overrides: Partial<Record<keyof InviteLinkUseCases, unknown>> = {}): InviteLinkUseCases {
  const unused = { execute: vi.fn().mockRejectedValue(new Error("not exercised")) };
  return {
    getInviteLinkStatus: unused,
    createInviteLink: unused,
    revokeInviteLink: unused,
    previewInviteLink: unused,
    joinViaInviteLink: unused,
    ...overrides,
  } as InviteLinkUseCases;
}

function fakeMeter() {
  const counters = new Map<string, { add: ReturnType<typeof vi.fn> }>();
  return {
    createCounter: (name: string) => {
      const counter = { add: vi.fn() };
      counters.set(name, counter);
      return counter;
    },
    counters,
  };
}

const OUTCOMES = "knowhow.accounts.invite_link.join.outcomes";

function adminSession(role: "admin" | "member" = "admin") {
  return { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role, sessionId: "s-1" }) };
}

function server(inviteLink: InviteLinkUseCases | undefined, extra: Partial<AccountsServerDeps> = {}) {
  const deps = { resolveSession: adminSession(), inviteLink, publicSignupEnabled: true, sessionTtlMs: 3_600_000, trustedProxyHops: 1, ...extra };
  return createAccountsServer(deps as unknown as AccountsServerDeps).server;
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

async function call(srv: ReturnType<typeof server>, opts: { url: string; method: string; headers?: Record<string, string>; body?: unknown; raw?: string }): Promise<FakeResponse> {
  const chunks = opts.raw !== undefined ? [Buffer.from(opts.raw)] : opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
  const req = Object.assign(Readable.from(chunks), {
    url: opts.url,
    method: opts.method,
    headers: opts.headers ?? {},
    socket: { remoteAddress: "203.0.113.9" },
  }) as unknown as IncomingMessage;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  (srv.listeners("request")[0] as (r: IncomingMessage, s: ServerResponse) => void)(req, res as unknown as ServerResponse);
  await finished;
  return res;
}

const ADMIN = { cookie: `${SESSION_COOKIE_NAME}=tok` };
const CSRF = { cookie: `${CSRF_COOKIE_NAME}=c1`, [CSRF_HEADER_NAME]: "c1" };
const JOIN_BODY = { token: "t", email: "ann@acme.test", password: "correct horse battery" };

describe("GET /api/accounts/invite-link", () => {
  it("returns the status for the session's tenant, never a token", async () => {
    const status = { link: { allowedEmailDomain: "acme.test", expiresAt: "2026-08-03T00:00:00.000Z", expired: false } };
    const getInviteLinkStatus = { execute: vi.fn().mockResolvedValue(status) };

    const res = await call(server(useCases({ getInviteLinkStatus })), { url: "/api/accounts/invite-link", method: "GET", headers: ADMIN });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(status);
    expect(getInviteLinkStatus.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1" });
  });

  it("answers 401 without a session cookie", async () => {
    const res = await call(server(useCases()), { url: "/api/accounts/invite-link", method: "GET" });

    expect(res.status).toBe(401);
  });

  it("answers 403 when the use case refuses a member", async () => {
    const getInviteLinkStatus = { execute: vi.fn().mockRejectedValue(new ForbiddenError("invite", "Member")) };

    const res = await call(server(useCases({ getInviteLinkStatus })), { url: "/api/accounts/invite-link", method: "GET", headers: ADMIN });

    expect(res.status).toBe(403);
  });

  it("answers 404 when invite links are not wired", async () => {
    const res = await call(server(undefined), { url: "/api/accounts/invite-link", method: "GET", headers: ADMIN });

    expect(res.status).toBe(404);
  });
});

describe("POST /api/accounts/invite-link", () => {
  it("creates the link from the session's identity and returns the token once", async () => {
    const result = { token: "raw", allowedEmailDomain: "acme.test", expiresAt: "2026-08-03T00:00:00.000Z" };
    const createInviteLink = { execute: vi.fn().mockResolvedValue(result) };

    const res = await call(server(useCases({ createInviteLink })), {
      url: "/api/accounts/invite-link",
      method: "POST",
      headers: ADMIN,
      body: { allowedEmailDomain: "acme.test", tenantId: "evil", actingRole: "admin" },
    });

    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual(result);
    expect(createInviteLink.execute).toHaveBeenCalledWith({ actingUserId: "user-1", actingRole: "admin", tenantId: "tenant-1", allowedEmailDomain: "acme.test" });
  });

  it("accepts an empty body (the use case refuses the missing domain)", async () => {
    const createInviteLink = { execute: vi.fn().mockResolvedValue({ token: "raw", allowedEmailDomain: "acme.test", expiresAt: "x" }) };

    const res = await call(server(useCases({ createInviteLink })), { url: "/api/accounts/invite-link", method: "POST", headers: ADMIN });

    expect(res.status).toBe(201);
  });

  it("maps a refused domain to 400 validation_failed", async () => {
    const createInviteLink = { execute: vi.fn().mockRejectedValue(new ValidationError("allowedEmailDomain", "public mail providers cannot be claimed")) };

    const res = await call(server(useCases({ createInviteLink })), { url: "/api/accounts/invite-link", method: "POST", headers: ADMIN, body: { allowedEmailDomain: "gmail.com" } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "allowedEmailDomain" });
  });

  it("answers 429 once the tenant bucket is spent", async () => {
    const createInviteLink = { execute: vi.fn() };
    const srv = server(useCases({ createInviteLink }), { rateLimiters: { inviteTenant: { tryConsume: () => false } } });

    const res = await call(srv, { url: "/api/accounts/invite-link", method: "POST", headers: ADMIN, body: {} });

    expect(res.status).toBe(429);
    expect(createInviteLink.execute).not.toHaveBeenCalled();
  });
});

describe("POST /api/accounts/invite-link permission before bucket", () => {
  it("refuses a member with 403 without drawing from the tenant bucket", async () => {
    const tryConsume = vi.fn().mockReturnValue(true);
    const createInviteLink = { execute: vi.fn() };
    const srv = server(useCases({ createInviteLink }), { resolveSession: adminSession("member"), rateLimiters: { inviteTenant: { tryConsume } } });

    const res = await call(srv, { url: "/api/accounts/invite-link", method: "POST", headers: ADMIN, body: {} });

    expect(res.status).toBe(403);
    expect(tryConsume).not.toHaveBeenCalled();
    expect(createInviteLink.execute).not.toHaveBeenCalled();
  });

  it("still answers 401 to an unauthenticated caller before anything else", async () => {
    const tryConsume = vi.fn().mockReturnValue(true);
    const res = await call(server(useCases(), { rateLimiters: { inviteTenant: { tryConsume } } }), { url: "/api/accounts/invite-link", method: "POST", body: {} });

    expect(res.status).toBe(401);
    expect(tryConsume).not.toHaveBeenCalled();
  });

  it("maps an SSO outage to 503 sso_unavailable", async () => {
    const createInviteLink = { execute: vi.fn().mockRejectedValue(new SsoUnavailableError()) };

    const res = await call(server(useCases({ createInviteLink })), { url: "/api/accounts/invite-link", method: "POST", headers: ADMIN, body: { allowedEmailDomain: "acme.test" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "sso_unavailable" });
  });
});

describe("DELETE /api/accounts/invite-link", () => {
  it("revokes the tenant's link", async () => {
    const revokeInviteLink = { execute: vi.fn().mockResolvedValue(undefined) };

    const res = await call(server(useCases({ revokeInviteLink })), { url: "/api/accounts/invite-link", method: "DELETE", headers: ADMIN });

    expect(res.status).toBe(204);
    expect(revokeInviteLink.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1" });
  });
});

describe("POST /api/accounts/join/preview", () => {
  it("maps an SSO outage to 503 sso_unavailable", async () => {
    const previewInviteLink = { execute: vi.fn().mockRejectedValue(new SsoUnavailableError()) };

    const res = await call(server(useCases({ previewInviteLink })), { url: "/api/accounts/join/preview", method: "POST", headers: CSRF, body: { token: "t" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "sso_unavailable" });
  });

  it("maps an SSO outage on join to 503 sso_unavailable, without a session cookie", async () => {
    const joinViaInviteLink = { execute: vi.fn().mockRejectedValue(new SsoUnavailableError()) };

    const res = await call(server(useCases({ joinViaInviteLink })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: { token: "t", email: "a@acme.test", password: "correct-horse-battery" } });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "sso_unavailable" });
    expect(res.headers?.["set-cookie"]).toBeUndefined();
  });

  it("answers the password method with the domain", async () => {
    const previewInviteLink = { execute: vi.fn().mockResolvedValue({ ok: true, method: "password", domain: "acme.test" }) };

    const res = await call(server(useCases({ previewInviteLink })), { url: "/api/accounts/join/preview", method: "POST", headers: CSRF, body: { token: "t" } });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ method: "password", domain: "acme.test" });
  });

  it("answers 410 for a dead link", async () => {
    const previewInviteLink = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "invalid_or_expired_link" }) };

    const res = await call(server(useCases({ previewInviteLink })), { url: "/api/accounts/join/preview", method: "POST", headers: CSRF, body: { token: "t" } });

    expect(res.status).toBe(410);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_or_expired_link" });
  });

  it("answers 403 without the CSRF pair, before any use case", async () => {
    const previewInviteLink = { execute: vi.fn() };

    const res = await call(server(useCases({ previewInviteLink })), { url: "/api/accounts/join/preview", method: "POST", body: { token: "t" } });

    expect(res.status).toBe(403);
    expect(previewInviteLink.execute).not.toHaveBeenCalled();
  });

  it("answers 400 for a missing token", async () => {
    const res = await call(server(useCases()), { url: "/api/accounts/join/preview", method: "POST", headers: CSRF, body: {} });

    expect(res.status).toBe(400);
  });

  it("answers 429 from its own bucket, never the shared auth bucket", async () => {
    const authIp = { tryConsume: vi.fn(() => false) };
    const joinIp = { tryConsume: vi.fn(() => false) };
    const srv = server(useCases(), { rateLimiters: { authIp, joinIp } });

    const res = await call(srv, { url: "/api/accounts/join/preview", method: "POST", headers: CSRF, body: { token: "t" } });

    expect(res.status).toBe(429);
    expect(joinIp.tryConsume).toHaveBeenCalledWith("203.0.113.9");
    expect(authIp.tryConsume).not.toHaveBeenCalled();
  });
});

describe("POST /api/accounts/join", () => {
  const ok = { ok: true, token: "session-token", session: { userId: "u-9", tenantId: "tenant-1" } };

  it("creates the member and sets the session cookie", async () => {
    const joinViaInviteLink = { execute: vi.fn().mockResolvedValue(ok) };

    const res = await call(server(useCases({ joinViaInviteLink })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: { ...JOIN_BODY, role: "admin" } });

    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ userId: "u-9", tenantId: "tenant-1", role: "member" });
    expect(res.headers?.["set-cookie"]).toContain(`${SESSION_COOKIE_NAME}=session-token`);
    expect(joinViaInviteLink.execute).toHaveBeenCalledWith(JOIN_BODY);
  });

  it("records one auth.login for the new member, and none when the join is refused", async () => {
    const emitted: Array<{ action: string; tenantId: string; status: number; actor: { userId: string; role: string } }> = [];
    const audit = { emitter: { emit: (e: never) => void emitted.push(e) }, admin: undefined };
    const joined = await call(server(useCases({ joinViaInviteLink: { execute: vi.fn().mockResolvedValue(ok) } }), { audit } as never), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });
    expect(joined.status).toBe(201);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ action: "auth.login", tenantId: "tenant-1", status: 201, actor: { userId: "u-9", role: "member" } });

    emitted.length = 0;
    const refused = await call(server(useCases({ joinViaInviteLink: { execute: vi.fn().mockResolvedValue({ ok: false, reason: "invalid_or_expired_link" }) } }), { audit } as never), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });
    expect(refused.status).toBe(410);
    expect(emitted).toEqual([]);
  });

  it.each([
    ["invalid_or_expired_link", 410],
    ["domain_not_allowed", 400],
  ])("maps the refusal %s to %i", async (reason, status) => {
    const joinViaInviteLink = { execute: vi.fn().mockResolvedValue({ ok: false, reason }) };

    const res = await call(server(useCases({ joinViaInviteLink })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });

    expect(res.status).toBe(status);
    expect(JSON.parse(res.body)).toEqual({ error: reason });
    expect(res.headers?.["set-cookie"]).toBeUndefined();
  });

  it("maps a weak password to 400 and a taken email to 409", async () => {
    const weak = { execute: vi.fn().mockRejectedValue(new ValidationError("password", "too short")) };
    const taken = { execute: vi.fn().mockRejectedValue(new EmailAlreadyInUseError("ann@acme.test")) };

    const weakRes = await call(server(useCases({ joinViaInviteLink: weak })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });
    const takenRes = await call(server(useCases({ joinViaInviteLink: taken })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });

    expect([weakRes.status, takenRes.status]).toEqual([400, 409]);
    expect(JSON.parse(takenRes.body)).toEqual({ error: "email_in_use" });
  });

  it("answers 202 with joined_sign_in_required and no cookie when the account exists but SSO now applies", async () => {
    const joinViaInviteLink = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "joined_sign_in_required" }) };

    const res = await call(server(useCases({ joinViaInviteLink })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });

    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ outcome: "joined_sign_in_required" });
    expect(res.headers?.["set-cookie"]).toBeUndefined();
  });

  it("answers 403 without the CSRF pair", async () => {
    const joinViaInviteLink = { execute: vi.fn() };

    const res = await call(server(useCases({ joinViaInviteLink })), { url: "/api/accounts/join", method: "POST", body: JOIN_BODY });

    expect(res.status).toBe(403);
    expect(joinViaInviteLink.execute).not.toHaveBeenCalled();
  });

  it("answers 429 when the per-email bucket is spent", async () => {
    const joinViaInviteLink = { execute: vi.fn() };
    const authEmail = { tryConsume: vi.fn(() => false) };

    const res = await call(server(useCases({ joinViaInviteLink }), { rateLimiters: { authEmail } }), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });

    expect(res.status).toBe(429);
    expect(authEmail.tryConsume).toHaveBeenCalledWith("join-email:ann@acme.test");
    expect(joinViaInviteLink.execute).not.toHaveBeenCalled();
  });

  it("never logs the token", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const joinViaInviteLink = { execute: vi.fn().mockResolvedValue(ok) };

    await call(server(useCases({ joinViaInviteLink })), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: { ...JOIN_BODY, token: "SECRET-LINK-TOKEN" } });

    expect(JSON.stringify(info.mock.calls)).not.toContain("SECRET-LINK-TOKEN");
    expect(info).toHaveBeenCalledWith("accounts: invite link joined", { userId: "u-9", tenantId: "tenant-1", ip: "203.0.113.9" });
    info.mockRestore();
  });

  it("answers 404 when invite links are not wired", async () => {
    const res = await call(server(undefined), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: JOIN_BODY });

    expect(res.status).toBe(404);
  });
});

describe("join outcome counter", () => {
  const count = async (url: string, useCase: Partial<Record<keyof InviteLinkUseCases, unknown>>, body: unknown) => {
    const meter = fakeMeter();
    await call(server(useCases(useCase), { meter: meter as never }), { url, method: "POST", headers: CSRF, body });
    return meter.counters.get(OUTCOMES)?.add;
  };

  it("counts a dead preview with its internal cause", async () => {
    const previewInviteLink = { execute: vi.fn().mockResolvedValue({ ok: false, reason: "invalid_or_expired_link", cause: "creator_inactive" }) };
    const add = await count("/api/accounts/join/preview", { previewInviteLink }, { token: "t" });
    expect(add).toHaveBeenCalledWith(1, { route: "preview", outcome: "invalid_or_expired_link", cause: "creator_inactive" });
  });

  it("counts a joined member", async () => {
    const joinViaInviteLink = { execute: vi.fn().mockResolvedValue({ ok: true, token: "tok", session: { userId: "u", tenantId: "t" } }) };
    const add = await count("/api/accounts/join", { joinViaInviteLink }, JOIN_BODY);
    expect(add).toHaveBeenCalledWith(1, { route: "join", outcome: "joined" });
  });

  it.each([
    ["domain_not_allowed", { ok: false, reason: "domain_not_allowed" }],
  ])("counts a refused join: %s", async (outcome, result) => {
    const add = await count("/api/accounts/join", { joinViaInviteLink: { execute: vi.fn().mockResolvedValue(result) } }, JOIN_BODY);
    expect(add).toHaveBeenCalledWith(1, { route: "join", outcome });
  });

  it.each([
    ["email_in_use", new EmailAlreadyInUseError("ann@acme.test")],
    ["weak_password", new ValidationError("password", "too short")],
  ])("counts a thrown refusal: %s", async (outcome, error) => {
    const add = await count("/api/accounts/join", { joinViaInviteLink: { execute: vi.fn().mockRejectedValue(error) } }, JOIN_BODY);
    expect(add).toHaveBeenCalledWith(1, { route: "join", outcome });
  });
});

describe("error paths shared by the invite-link routes", () => {
  const refusing = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "InviteLink")) };

  it.each([
    ["create", "/api/accounts/invite-link", "POST"],
    ["revoke", "/api/accounts/invite-link", "DELETE"],
  ])("answers 401 on %s without a session", async (_name, url, method) => {
    const resolveSession = { execute: vi.fn().mockResolvedValue({ ok: false }) };

    const res = await call(server(useCases(), { resolveSession } as Partial<AccountsServerDeps>), { url, method, headers: ADMIN, body: {} });

    expect(res.status).toBe(401);
  });

  it.each([
    ["create", "/api/accounts/invite-link", ADMIN],
    ["preview", "/api/accounts/join/preview", CSRF],
    ["join", "/api/accounts/join", CSRF],
  ])("answers 400 for malformed JSON on %s", async (_name, url, headers) => {
    const res = await call(server(useCases()), { url, method: "POST", headers, raw: "{not json" });

    expect(res.status).toBe(400);
  });

  it("rejects an invalid create body with 400 invalid_argument", async () => {
    const res = await call(server(useCases()), { url: "/api/accounts/invite-link", method: "POST", headers: ADMIN, body: { allowedEmailDomain: 5 } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("rejects an invalid join body with 400 invalid_argument", async () => {
    const res = await call(server(useCases()), { url: "/api/accounts/join", method: "POST", headers: CSRF, body: { token: "t" } });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
  });

  it("maps a use-case refusal on revoke to 403", async () => {
    const res = await call(server(useCases({ revokeInviteLink: refusing })), { url: "/api/accounts/invite-link", method: "DELETE", headers: ADMIN });

    expect(res.status).toBe(403);
  });

  it("maps a use-case refusal on preview to its status", async () => {
    const res = await call(server(useCases({ previewInviteLink: refusing })), { url: "/api/accounts/join/preview", method: "POST", headers: CSRF, body: { token: "t" } });

    expect(res.status).toBe(403);
  });
});
