// HTTP mapping for the SSO routes: real node:http socket, every use case faked. Proves cookies, rate limits,
// status mapping, the generic error redirects, and that the no-plugin default answers like a password-only server.
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../../domain/errors.js";
import { hashOpaqueToken } from "../../domain/hash-token.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { buildDeps } from "./http-test-support.js";
import { ssoBindingCookieName } from "./session-cookie.js";

const ADMIN = { ok: true as const, userId: "u1", tenantId: "tenant-1", role: "admin" as const, sessionId: "s1" };
const CONFIG = { id: "c1", tenantId: "tenant-1", issuer: "https://idp", clientId: "cid", allowedEmailDomain: "acme.test", ssoEnforced: false, status: "active" as const, hasBeenUsedSuccessfully: false, createdAt: "t", updatedAt: "t" };
const BODY = { issuer: "https://idp", clientId: "cid", clientSecret: "TOP-SECRET", allowedEmailDomain: "acme.test" };
const STATE_HASH = hashOpaqueToken("state-1").toString("hex");

type Sso = NonNullable<AccountsServerDeps["sso"]>;

function fakeSso(over: Partial<Sso> = {}): Sso {
  return {
    resolveLoginMethod: { execute: vi.fn(async () => ({ method: "password" as const })) },
    completeSsoLogin: { execute: vi.fn(async () => ({ ok: false as const, reason: "idp_unavailable" as const })), abandon: vi.fn(async () => true) },
    getSsoConfig: { execute: vi.fn(async () => ({ ok: true as const, config: CONFIG })) },
    configureSso: { execute: vi.fn(async () => ({ ok: true as const, config: CONFIG })) },
    updateSsoConfig: { execute: vi.fn(async () => ({ ok: true as const, config: CONFIG })) },
    disableSso: { execute: vi.fn(async () => ({ ok: true as const })) },
    redirectBaseUrl: "https://kb.example.com/",
    available: true,
    ...over,
  };
}

describe("SSO routes - HTTP mapping", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.restoreAllMocks();
  });

  async function start(deps: Partial<AccountsServerDeps>, session: unknown = ADMIN) {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = createAccountsServer(buildDeps({ resolveSession: { execute: vi.fn(async () => session) } as never, ...deps }));
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    return (method: string, path: string, body?: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
      fetch(base + path, { method, redirect: "manual", headers: { cookie: "knowhow_session=tok", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  }

  describe("GET /login-method", () => {
    it("sets the binding cookie and keeps the secret out of the body", async () => {
      const sso = fakeSso({
        resolveLoginMethod: { execute: vi.fn(async () => ({ method: "sso" as const, startUrl: "https://idp/authorize", passwordAllowed: true, browserBinding: { stateHash: "abcdef0123456789ffff", secret: "BIND-SECRET" } })) },
      });
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/login-method?email=Ann@Acme.test");

      expect(await res.json()).toEqual({ method: "sso", startUrl: "https://idp/authorize", passwordAllowed: true });
      expect(res.headers.get("cache-control")).toBe("no-store");
      const cookie = res.headers.get("set-cookie")!;
      expect(cookie).toContain("knowhow_sso_abcdef0123456789=BIND-SECRET");
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/SameSite=Lax/);
      expect(cookie).toMatch(/Path=\/api\/accounts/);
      expect(cookie).toMatch(/Max-Age=600/);
      expect(sso.resolveLoginMethod.execute).toHaveBeenCalledWith({ email: "ann@acme.test", redirectUri: "https://kb.example.com/api/accounts/sso/callback" });
    });

    it.each([
      ["a non-hex state hash", { stateHash: "zz\r\nSet-Cookie: x=y", secret: "BIND-SECRET" }],
      ["a secret with cookie attributes", { stateHash: "abcdef0123456789ffff", secret: "x; Domain=evil.test" }],
    ])("answers password with no cookie for %s", async (_name, browserBinding) => {
      const sso = fakeSso({ resolveLoginMethod: { execute: vi.fn(async () => ({ method: "sso" as const, startUrl: "https://idp/authorize", passwordAllowed: true, browserBinding })) } });
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/login-method?email=a@acme.test");

      expect(await res.json()).toEqual({ method: "password" });
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it("answers password with no cookie when the port says password", async () => {
      const call = await start({ sso: fakeSso() });

      const res = await call("GET", "/api/accounts/login-method?email=a@acme.test");

      expect(await res.json()).toEqual({ method: "password" });
      expect(res.headers.get("set-cookie")).toBeNull();
    });

    it("answers password without asking the port when no redirect base is configured", async () => {
      const sso = fakeSso({ redirectBaseUrl: null });
      const call = await start({ sso });

      expect(await (await call("GET", "/api/accounts/login-method?email=a@acme.test")).json()).toEqual({ method: "password" });
      expect(sso.resolveLoginMethod.execute).not.toHaveBeenCalled();
    });

    it("never asks the port when no plugin is loaded, even with a redirect base configured", async () => {
      const sso = fakeSso({ available: false });
      const call = await start({ sso });

      expect(await (await call("GET", "/api/accounts/login-method?email=a@acme.test")).json()).toEqual({ method: "password" });
      expect(sso.resolveLoginMethod.execute).not.toHaveBeenCalled();
      const callback = await call("GET", "/api/accounts/sso/callback?code=c&state=s");
      expect(callback.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
      expect(sso.completeSsoLogin.execute).not.toHaveBeenCalled();
    });

    it("400s a missing email", async () => {
      const call = await start({ sso: fakeSso() });

      expect((await call("GET", "/api/accounts/login-method")).status).toBe(400);
    });

    it("429s from the per-IP bucket and the per-email bucket", async () => {
      const exhausted = { tryConsume: () => false };
      const permissive = { tryConsume: () => true };
      const byIp = await start({ sso: fakeSso(), rateLimiters: { loginMethodIp: exhausted, loginMethodEmail: permissive } });
      expect((await byIp("GET", "/api/accounts/login-method?email=a@acme.test")).status).toBe(429);
      await close?.();

      const byEmail = await start({ sso: fakeSso(), rateLimiters: { loginMethodIp: permissive, loginMethodEmail: exhausted } });
      expect((await byEmail("GET", "/api/accounts/login-method?email=a@acme.test")).status).toBe(429);
    });

    it("does not log the email when the per-email bucket rejects", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const call = await start({ sso: fakeSso(), rateLimiters: { loginMethodIp: { tryConsume: () => true }, loginMethodEmail: { tryConsume: () => false } } });

      expect((await call("GET", "/api/accounts/login-method?email=victim@acme.test")).status).toBe(429);

      expect(JSON.stringify(warn.mock.calls)).not.toContain("victim");
      expect(warn).toHaveBeenCalledWith("accounts: rate limited", { route: "login-method", key: expect.stringMatching(/^[0-9a-f]{12}$/) });
      warn.mockRestore();
    });

    it("keys the per-email bucket by client IP and email, so another address cannot drain a victim's bucket", async () => {
      const keys: string[] = [];
      const call = await start({ sso: fakeSso(), trustedProxyHops: 1, rateLimiters: { loginMethodIp: { tryConsume: () => true }, loginMethodEmail: { tryConsume: (key: string) => (keys.push(key), true) } } });

      await call("GET", "/api/accounts/login-method?email=A@acme.test", undefined, { "x-forwarded-for": "203.0.113.7" });
      await call("GET", "/api/accounts/login-method?email=a@acme.test", undefined, { "x-forwarded-for": "198.51.100.9" });

      expect(new Set(keys).size).toBe(2);
      expect(keys.every((key) => key.includes("a@acme.test"))).toBe(true);
    });

    it("does not consume the login buckets, so discovery cannot starve POST /login", async () => {
      const consumed: string[] = [];
      const spy = (name: string) => ({ tryConsume: () => (consumed.push(name), true) });
      const call = await start({ sso: fakeSso(), rateLimiters: { authIp: spy("authIp"), authEmail: spy("authEmail"), loginMethodIp: spy("loginMethodIp"), loginMethodEmail: spy("loginMethodEmail") } });

      expect((await call("GET", "/api/accounts/login-method?email=a@acme.test")).status).toBe(200);
      expect(consumed).toEqual(["loginMethodIp", "loginMethodEmail"]);
    });

  });

  describe("GET /sso/callback", () => {
    it("on success sets the session cookie, clears the binding cookie and redirects to /admin", async () => {
      const sso = fakeSso({
        completeSsoLogin: { execute: vi.fn(async () => ({ ok: true as const, token: "SESSION-TOKEN", session: { id: "s", userId: "u", tenantId: "t" } as never, role: "admin" as const })), abandon: vi.fn(async () => true) },
      });
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/sso/callback?code=c&state=state-1", undefined, { cookie: `${ssoBindingCookieName(STATE_HASH)}=BIND` });

      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/admin");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const cookies = res.headers.getSetCookie();
      expect(cookies.some((c) => c.startsWith("knowhow_session=SESSION-TOKEN"))).toBe(true);
      expect(cookies.some((c) => c.startsWith(`${ssoBindingCookieName(STATE_HASH)}=;`) && c.includes("Max-Age=0"))).toBe(true);
      expect(sso.completeSsoLogin.execute).toHaveBeenCalledWith({ state: "state-1", authorizationCode: "c", redirectUri: "https://kb.example.com/api/accounts/sso/callback", browserBinding: "BIND" });
    });

    it("records auth.sso_login with the role from the sign-in result and resolves no second session", async () => {
      const sso = fakeSso({
        completeSsoLogin: { execute: vi.fn(async () => ({ ok: true as const, token: "SESSION-TOKEN", session: { id: "s", userId: "u-9", tenantId: "t-9" } as never, role: "member" as const })), abandon: vi.fn(async () => true) },
      });
      const resolveSession = { execute: vi.fn(async () => { throw new Error("must not be called"); }) };
      const emitted: Array<{ action: string; tenantId: string; actor: unknown; status: number }> = [];
      const call = await start({ sso, resolveSession: resolveSession as never, audit: { emitter: { emit: (e) => void emitted.push(e) }, admin: {} as never } });

      const res = await call("GET", "/api/accounts/sso/callback?code=c&state=state-1", undefined, { cookie: `${ssoBindingCookieName(STATE_HASH)}=BIND` });

      expect(res.status).toBe(302);
      expect(emitted).toEqual([expect.objectContaining({ action: "auth.sso_login", tenantId: "t-9", actor: { userId: "u-9", role: "member" }, status: 302 })]);
      expect(resolveSession.execute).not.toHaveBeenCalled();
    });

    it.each([
      ["idp_unavailable", "idp_unavailable"],
      ["domain_not_allowed", "domain_not_allowed"],
      ["email_not_verified", "email_not_verified"],
      ["binding_mismatch", "sign_in_failed"],
      ["invalid_or_expired_attempt", "sign_in_failed"],
      ["unauthenticated", "sign_in_failed"],
    ])("redirects a %s failure to the login page as ssoError=%s, with no session cookie", async (reason, shown) => {
      const sso = fakeSso({ completeSsoLogin: { execute: vi.fn(async () => ({ ok: false as const, reason: reason as never })), abandon: vi.fn() } });
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/sso/callback?code=c&state=state-1");

      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`/admin/login?ssoError=${shown}`);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.getSetCookie().some((c) => c.startsWith("knowhow_session="))).toBe(false);
    });

    it("redirects generically when the use case throws", async () => {
      const sso = fakeSso({ completeSsoLogin: { execute: vi.fn(async () => { throw new Error("db down"); }), abandon: vi.fn() } });
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/sso/callback?code=c&state=state-1");

      expect(res.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    });

    it("ends the attempt when the IdP returned an error, then redirects generically", async () => {
      const sso = fakeSso();
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/sso/callback?error=access_denied&state=state-1", undefined, { cookie: `${ssoBindingCookieName(STATE_HASH)}=BIND` });

      expect(sso.completeSsoLogin.abandon).toHaveBeenCalledWith({ state: "state-1", browserBinding: "BIND" });
      expect(sso.completeSsoLogin.execute).not.toHaveBeenCalled();
      expect(res.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
    });

    it.each([[true, "idp_error"], [false, "idp_error_unmatched"]])("counts an IdP-error callback (abandon matched=%s) as %s", async (matched, reason) => {
      const adds: Array<Record<string, string> | undefined> = [];
      const meter = { createCounter: (name: string) => ({ add: (_v: number, a?: Record<string, string>) => { if (name === "knowhow.accounts.sso.login.failures") adds.push(a); } }) };
      const sso = fakeSso({ completeSsoLogin: { execute: vi.fn(), abandon: vi.fn(async () => matched) } });
      const call = await start({ sso, meter: meter as never });

      await call("GET", "/api/accounts/sso/callback?error=access_denied&state=state-1");

      expect(adds).toEqual([{ reason }]);
    });

    it("redirects generically, without calling the use case, when code or state is missing", async () => {
      const sso = fakeSso();
      const call = await start({ sso });

      const res = await call("GET", "/api/accounts/sso/callback");

      expect(res.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
      expect(sso.completeSsoLogin.execute).not.toHaveBeenCalled();
    });

    it("429s from the per-IP bucket", async () => {
      const call = await start({ sso: fakeSso(), rateLimiters: { authIp: { tryConsume: () => false } } });

      expect((await call("GET", "/api/accounts/sso/callback?code=c&state=s")).status).toBe(429);
    });
  });

  describe("/sso-config", () => {
    it("GET returns the config DTO (no tenant id, no secret), availability and the redirect URI", async () => {
      const call = await start({ sso: fakeSso() });

      const body = await (await call("GET", "/api/accounts/sso-config")).json();

      expect(body).toEqual({ config: expect.objectContaining({ id: "c1", issuer: "https://idp" }), available: true, redirectUri: "https://kb.example.com/api/accounts/sso/callback" });
      expect(JSON.stringify(body)).not.toContain("tenant-1");
    });

    it("requires a session", async () => {
      const call = await start({ sso: fakeSso() }, { ok: false });

      expect((await call("GET", "/api/accounts/sso-config")).status).toBe(401);
    });

    it("POST creates with 201 and takes the tenant from the session, not the body", async () => {
      const sso = fakeSso();
      const call = await start({ sso });

      const res = await call("POST", "/api/accounts/sso-config", { ...BODY, tenantId: "attacker-tenant" });

      expect(res.status).toBe(201);
      expect(sso.configureSso.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", ...BODY });
      expect(JSON.stringify(await res.json())).not.toContain("TOP-SECRET");
    });

    it("passes a valid groupsClaim through and echoes it from GET", async () => {
      const sso = fakeSso({ getSsoConfig: { execute: vi.fn(async () => ({ ok: true as const, config: { ...CONFIG, groupsClaim: "groups" } })) } });
      const call = await start({ sso });

      expect((await call("POST", "/api/accounts/sso-config", { ...BODY, groupsClaim: "https://acme.test/groups" })).status).toBe(201);
      expect(sso.configureSso.execute).toHaveBeenCalledWith(expect.objectContaining({ groupsClaim: "https://acme.test/groups" }));
      expect((await (await call("GET", "/api/accounts/sso-config")).json()).config.groupsClaim).toBe("groups");
    });

    it.each(["", "has space", "x".repeat(65), "gr\noups", "groups;drop"])("400s the groupsClaim %j", async (groupsClaim) => {
      const sso = fakeSso();
      const call = await start({ sso });

      expect((await call("POST", "/api/accounts/sso-config", { ...BODY, groupsClaim })).status).toBe(400);
      expect(sso.configureSso.execute).not.toHaveBeenCalled();
    });

    it("PUT updates, passing ssoEnforced", async () => {
      const sso = fakeSso();
      const call = await start({ sso });

      const res = await call("PUT", "/api/accounts/sso-config", { ...BODY, ssoEnforced: true });

      expect(res.status).toBe(200);
      expect(sso.updateSsoConfig.execute).toHaveBeenCalledWith(expect.objectContaining({ ssoEnforced: true, tenantId: "tenant-1" }));
    });

    it("PUT passes groupsClaim through, and a body without it passes none (full replace clears)", async () => {
      const sso = fakeSso();
      const call = await start({ sso });

      expect((await call("PUT", "/api/accounts/sso-config", { ...BODY, groupsClaim: "groups" })).status).toBe(200);
      expect((await call("PUT", "/api/accounts/sso-config", BODY)).status).toBe(200);
      expect(sso.updateSsoConfig.execute).toHaveBeenNthCalledWith(1, expect.objectContaining({ groupsClaim: "groups" }));
      expect(vi.mocked(sso.updateSsoConfig.execute).mock.calls[1]![0]).not.toHaveProperty("groupsClaim");
      expect((await call("PUT", "/api/accounts/sso-config", { ...BODY, groupsClaim: "has space" })).status).toBe(400);
    });

    it("logs whether a groups claim is set, never its value", async () => {
      const info = vi.spyOn(console, "info");
      const sso = fakeSso({ configureSso: { execute: vi.fn(async () => ({ ok: true as const, config: { ...CONFIG, groupsClaim: "https://acme.test/groups" } })) } });
      await (await start({ sso }))("POST", "/api/accounts/sso-config", { ...BODY, groupsClaim: "https://acme.test/groups" });
      expect(info).toHaveBeenCalledWith("accounts: SSO configured", expect.objectContaining({ groupsClaimSet: true }));
      expect(JSON.stringify(info.mock.calls)).not.toContain("acme.test/groups");
    });

    it("400s an invalid body and never logs the secret", async () => {
      const info = vi.spyOn(console, "info");
      const call = await start({ sso: fakeSso() });

      expect((await call("POST", "/api/accounts/sso-config", { issuer: "x" })).status).toBe(400);
      // An empty body must answer 400, not leave the request hanging.
      expect((await call("POST", "/api/accounts/sso-config", "")).status).toBe(400);
      await call("POST", "/api/accounts/sso-config", BODY);
      expect(JSON.stringify(info.mock.calls)).not.toContain("TOP-SECRET");
    });

    it("403s when CASL refuses, 429s when the tenant bucket is empty", async () => {
      const refused = fakeSso({ configureSso: { execute: vi.fn(async () => { throw new ForbiddenError("manage", "SsoConfig"); }) } });
      expect((await (await start({ sso: refused }, { ...ADMIN, role: "member" }))("POST", "/api/accounts/sso-config", BODY)).status).toBe(403);
      await close?.();

      const limited = await start({ sso: fakeSso(), rateLimiters: { ssoConfigTenant: { tryConsume: () => false } } });
      expect((await limited("POST", "/api/accounts/sso-config", BODY)).status).toBe(429);
    });

    it("a member's refused write never draws from the tenant bucket", async () => {
      const tryConsume = vi.fn(() => true);
      const call = await start({ sso: fakeSso(), rateLimiters: { ssoConfigTenant: { tryConsume } } }, { ...ADMIN, role: "member" });
      expect((await call("POST", "/api/accounts/sso-config", BODY)).status).toBe(403);
      expect((await call("PUT", "/api/accounts/sso-config", BODY)).status).toBe(403);
      expect(tryConsume).not.toHaveBeenCalled();
    });

    it.each([
      ["already_exists", 409], ["domain_taken", 409], ["not_found", 404], ["discovery_failed", 400],
      ["invalid_domain", 400], ["enforcement_not_allowed", 409], ["unavailable", 503],
    ] as const)("maps the plugin reason %s to HTTP %i", async (reason, status) => {
      const sso = fakeSso({ updateSsoConfig: { execute: vi.fn(async () => ({ ok: false as const, reason })) } });
      const call = await start({ sso });

      const res = await call("PUT", "/api/accounts/sso-config", BODY);

      expect(res.status).toBe(status);
      expect((await res.json()).error).toBe(reason);
    });

    it("POST /disable answers 204, and maps not_found", async () => {
      const call = await start({ sso: fakeSso() });
      expect((await call("POST", "/api/accounts/sso-config/disable")).status).toBe(204);
      await close?.();

      const missing = await start({ sso: fakeSso({ disableSso: { execute: vi.fn(async () => ({ ok: false as const, reason: "not_found" as const })) } }) });
      expect((await missing("POST", "/api/accounts/sso-config/disable")).status).toBe(404);
    });

    it("falls back to 503 when a use case rejects unexpectedly", async () => {
      const sso = fakeSso({ getSsoConfig: { execute: vi.fn(async () => { throw new Error("boom"); }) } });
      const call = await start({ sso });

      expect((await call("GET", "/api/accounts/sso-config")).status).toBe(503);
    });
  });

  describe("with no plugin loaded (the default)", () => {
    it("is exactly a password-only server", async () => {
      const call = await start({});

      const method = await call("GET", "/api/accounts/login-method?email=a@acme.test");
      expect(method.status).toBe(200);
      expect(await method.json()).toEqual({ method: "password" });

      const callback = await call("GET", "/api/accounts/sso/callback?code=c&state=s");
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");

      const config = await call("GET", "/api/accounts/sso-config");
      expect(config.status).toBe(200);
      expect(await config.json()).toEqual({ config: null, available: false });
    });

    it.each([["POST", "/api/accounts/sso-config"], ["PUT", "/api/accounts/sso-config"], ["POST", "/api/accounts/sso-config/disable"]])("%s %s is 404 sso_unavailable", async (method, path) => {
      const call = await start({});

      const res = await call(method, path, BODY);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "sso_unavailable" });
    });

    it("keeps CASL: a member still cannot write config", async () => {
      const call = await start({}, { ...ADMIN, role: "member" });

      expect((await call("POST", "/api/accounts/sso-config", BODY)).status).toBe(403);
    });
  });
});
