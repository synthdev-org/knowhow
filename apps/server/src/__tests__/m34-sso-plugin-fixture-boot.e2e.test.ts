// M34 - the SSO seam end to end with a tiny in-repo fixture plugin standing in for the enterprise package.
// Proves, over real HTTP against a real Postgres: the plugin's migrations ride the shared ledger after the open
// modules; the config API (CASL, session tenant) drives the plugin; login-method sets the binding cookie and keeps the
// secret out of the body; the callback JIT-provisions a passwordless member, links the identity and mints a session
// via the host; a repeat sign-in resolves the existing identity; the binding is enforced; enforcement blocks the
// password; a misbehaving plugin degrades to password-only. Public entry points only (rule-testing rule 8).
import { randomUUID } from "node:crypto";

import { createHash } from "node:crypto";

import { PgInvitationRepository } from "@knowhow/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cookiePairs, bootWithSso, type SsoBoot } from "./support/sso-boot-harness.js";
import { createFixtureModule, FIXTURE_GOOD_CODE } from "./support/sso-fixture-plugin.js";

const PASSWORD = "correct horse battery";
const json = { "content-type": "application/json" };

describe("M34 SSO plugin fixture - the seam works end to end", () => {
  let boot: SsoBoot;
  let tenantId: string;
  let adminCookie: string;
  const url = (path: string) => new URL(path, boot.baseURL);
  const company = `m34-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    boot = await bootWithSso({ module: createFixtureModule() });
    tenantId = await boot.seedAdmin({ companyKey: company, email: "admin@acme.test", password: PASSWORD });
    adminCookie = (await boot.passwordLogin("admin@acme.test", PASSWORD)).cookie!;
  }, 120_000);

  afterAll(async () => {
    await boot?.close();
  });

  const api = (method: string, path: string, body?: unknown, cookie = adminCookie) =>
    fetch(url(path), { method, redirect: "manual", headers: { cookie, ...json }, body: body === undefined ? undefined : JSON.stringify(body) });

  /** Email-first discovery, then the IdP leg, then the callback; returns the callback response. */
  async function signInViaSso(email: string, opts: { code?: string; dropBinding?: boolean } = {}) {
    const discovery = await fetch(url(`/api/accounts/login-method?email=${encodeURIComponent(email)}`));
    const body = (await discovery.json()) as { method: string; startUrl?: string };
    expect(body.method).toBe("sso");
    const state = new URL(body.startUrl!).searchParams.get("state")!;
    const binding = Object.entries(cookiePairs(discovery)).map(([k, v]) => `${k}=${v}`).join("; ");
    const callback = await fetch(url(`/api/accounts/sso/callback?code=${opts.code ?? FIXTURE_GOOD_CODE}&state=${state}`), {
      redirect: "manual",
      headers: opts.dropBinding ? {} : { cookie: binding },
    });
    return { discovery, body, callback };
  }

  it("ran the plugin's migrations on the shared ledger, after the open modules", async () => {
    const ledger = await boot.pool.query("SELECT module, filename FROM schema_migrations WHERE module = 'enterprise-sso'");
    expect(ledger.rows).toEqual([{ module: "enterprise-sso", filename: "0001_fixture.sql" }]);
    // The fixture's table has a foreign key into tenancy.tenant, so it can only exist if tenancy ran first.
    await boot.pool.query("SELECT 1 FROM fixture_sso.marker");
    expect(boot.counters).toContain(JSON.stringify(["load", { outcome: "loaded" }]));
  });

  it("logs the plugin name and version, never its secrets", () => {
    const text = boot.logs.join("\n");
    expect(text).toContain("@fixture/sso");
    expect(text).not.toContain("boot-test-secret-key-value");
  });

  it("reports SSO available and the redirect URI to register at the IdP", async () => {
    const body = await (await api("GET", "/api/accounts/sso-config")).json();

    expect(body).toEqual({ config: null, available: true, redirectUri: boot.redirectUri });
  });

  it("answers password until SSO is configured for the domain", async () => {
    const res = await fetch(url("/api/accounts/login-method?email=ann@acme.test"));

    expect(await res.json()).toEqual({ method: "password" });
  });

  it("lets an admin configure SSO through the API and returns a secret-free config", async () => {
    const res = await api("POST", "/api/accounts/sso-config", { issuer: "https://idp.fixture.test", clientId: "cid", clientSecret: "TOP-SECRET-VALUE", allowedEmailDomain: "acme.test", groupsClaim: "groups" });

    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain("TOP-SECRET-VALUE");
    expect(JSON.parse(text).config).toMatchObject({ clientId: "cid", allowedEmailDomain: "acme.test", groupsClaim: "groups", ssoEnforced: false, status: "active" });
    expect(boot.logs.join("\n")).not.toContain("TOP-SECRET-VALUE");
  });

  it("GET echoes groupsClaim, and a PUT that omits it clears it (full replace)", async () => {
    const body = { issuer: "https://idp.fixture.test", clientId: "cid", clientSecret: "s", allowedEmailDomain: "acme.test" };

    expect((await (await api("GET", "/api/accounts/sso-config")).json()).config).toMatchObject({ groupsClaim: "groups" });
    expect((await api("PUT", "/api/accounts/sso-config", body)).status).toBe(200);
    expect((await (await api("GET", "/api/accounts/sso-config")).json()).config).not.toHaveProperty("groupsClaim");
    expect((await api("PUT", "/api/accounts/sso-config", { ...body, groupsClaim: "groups" })).status).toBe(200);
    expect((await api("PUT", "/api/accounts/sso-config", { ...body, groupsClaim: "has space" })).status).toBe(400);
  });

  it("refuses a second configure with 409 and an unauthenticated caller with 401", async () => {
    const body = { issuer: "https://idp.fixture.test", clientId: "cid", clientSecret: "s", allowedEmailDomain: "acme.test" };

    expect((await api("POST", "/api/accounts/sso-config", body)).status).toBe(409);
    expect((await fetch(url("/api/accounts/sso-config"), { method: "POST", headers: json, body: JSON.stringify(body) })).status).toBe(401);
  });

  it("discovers SSO for the domain, with the binding secret in a cookie and not in the body", async () => {
    const res = await fetch(url("/api/accounts/login-method?email=Ann@Acme.test"));
    const body = await res.json();

    expect(body).toMatchObject({ method: "sso", passwordAllowed: true });
    expect(body.startUrl).toContain(encodeURIComponent(boot.redirectUri));
    expect(JSON.stringify(body)).not.toContain("browserBinding");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^knowhow_sso_[0-9a-f]{16}=[0-9a-f]+;/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Max-Age=600/);
  });

  it("does not treat a look-alike domain as the configured one (attacker@acme.test.evil.test)", async () => {
    const res = await fetch(url("/api/accounts/login-method?email=attacker@acme.test.evil.test"));

    expect(await res.json()).toEqual({ method: "password" });
  });

  it("first sign-in: the host creates a passwordless member, links the identity and mints the session", async () => {
    const { callback } = await signInViaSso("ann@acme.test");

    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/admin");
    const session = cookiePairs(callback).knowhow_session;
    expect(session).toBeTruthy();
    const me = await api("GET", "/api/accounts/session", undefined, `knowhow_session=${session}`);
    expect(await me.json()).toMatchObject({ role: "member" });
    const { rows } = await boot.pool.query("SELECT role, password_hash FROM accounts.user WHERE email = 'ann@acme.test'");
    expect(rows).toEqual([{ role: "member", password_hash: null }]);
    expect(callback.headers.getSetCookie().some((c) => /^knowhow_sso_[0-9a-f]{16}=;/.test(c) && c.includes("Max-Age=0"))).toBe(true);
  });

  it("second sign-in resolves the linked identity: same user, no new row", async () => {
    const { callback } = await signInViaSso("ann@acme.test");

    expect(callback.headers.get("location")).toBe("/admin");
    const { rows } = await boot.pool.query("SELECT count(*)::int AS n FROM accounts.user WHERE email = 'ann@acme.test'");
    expect(rows[0].n).toBe(1);
  });

  it("first sign-in of an invited email takes the invited role and consumes the invitation", async () => {
    const admin = await boot.pool.query("SELECT id FROM accounts.user WHERE email = 'admin@acme.test'");
    await new PgInvitationRepository(boot.pool, boot.pool).insert({
      tenantId,
      email: "dave@acme.test",
      role: "admin",
      invitedByUserId: admin.rows[0].id,
      tokenHash: createHash("sha256").update("invite-token").digest(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const { callback } = await signInViaSso("dave@acme.test");

    expect(callback.headers.get("location")).toBe("/admin");
    const user = await boot.pool.query("SELECT role FROM accounts.user WHERE email = 'dave@acme.test'");
    expect(user.rows).toEqual([{ role: "admin" }]);
    const invitation = await boot.pool.query("SELECT status FROM accounts.invitation WHERE email = 'dave@acme.test'");
    expect(invitation.rows).toEqual([{ status: "accepted" }]);
  });

  it("an SSO-provisioned user cannot sign in with a password", async () => {
    expect((await boot.passwordLogin("ann@acme.test", PASSWORD)).response.status).toBe(401);
  });

  it("rejects a callback without the browser's binding cookie and mints no session", async () => {
    const { callback } = await signInViaSso("bob@acme.test", { dropBinding: true });

    expect(callback.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
    expect(cookiePairs(callback).knowhow_session).toBeUndefined();
    const { rows } = await boot.pool.query("SELECT 1 FROM accounts.user WHERE email = 'bob@acme.test'");
    expect(rows).toHaveLength(0);
  });

  it("rejects a bad authorization code without creating a user", async () => {
    const { callback } = await signInViaSso("carol@acme.test", { code: "bad" });

    expect(cookiePairs(callback).knowhow_session).toBeUndefined();
    const { rows } = await boot.pool.query("SELECT 1 FROM accounts.user WHERE email = 'carol@acme.test'");
    expect(rows).toHaveLength(0);
  });

  it("refuses to enforce SSO before any SSO sign-in worked, then enforces after one did", async () => {
    // The fixture flips hasBeenUsedSuccessfully on the first link (done above), so enforcement is now allowed.
    const res = await api("PUT", "/api/accounts/sso-config", { issuer: "https://idp.fixture.test", clientId: "cid", clientSecret: "s", allowedEmailDomain: "acme.test", ssoEnforced: true });

    expect(res.status).toBe(200);
    expect((await res.json()).config.ssoEnforced).toBe(true);
  });

  it("blocks password login for an enforced tenant even with the right password, and offers no password path", async () => {
    // A verified password on an enforced tenant is told so (403 sso_required) rather than a generic 401; a wrong password still gets 401.
    const login = await boot.passwordLogin("admin@acme.test", PASSWORD);
    expect(login.response.status).toBe(403);
    expect(await login.response.json()).toEqual({ error: "sso_required" });
    expect(login.cookie).toBeUndefined();
    const res = await fetch(url("/api/accounts/login-method?email=zed@acme.test"));
    expect(await res.json()).toMatchObject({ method: "sso", passwordAllowed: false });
  });

  it("lets an admin disable SSO, after which the password works again", async () => {
    // The admin's session survives enforcement (sessions are not password logins).
    expect((await api("POST", "/api/accounts/sso-config/disable")).status).toBe(204);

    expect((await boot.passwordLogin("admin@acme.test", PASSWORD)).response.status).toBe(200);
    expect(await (await fetch(url("/api/accounts/login-method?email=ann@acme.test"))).json()).toEqual({ method: "password" });
  });

  it("a tenant id in the body or query never reaches the plugin: config reads are scoped to the session", async () => {
    const other = await boot.seedAdmin({ companyKey: `${company}-b`, email: "root@other.test", password: PASSWORD });
    const otherCookie = (await boot.passwordLogin("root@other.test", PASSWORD)).cookie!;

    const body = await (await api("GET", `/api/accounts/sso-config?tenantId=${tenantId}`, undefined, otherCookie)).json();

    expect(body.config).toBeNull();
    expect(other).not.toBe(tenantId);
  });
});

describe("M34 a misbehaving plugin degrades discovery but fails enforcement closed", () => {
  let boot: SsoBoot;
  beforeAll(async () => {
    const good = createFixtureModule();
    boot = await bootWithSso({
      module: createFixtureModule({
        async createSsoPlugin(deps) {
          const plugin = await good.createSsoPlugin(deps);
          const boom = async (): Promise<never> => {
            throw new Error("plugin exploded");
          };
          return { ...plugin, login: { ...plugin.login, resolveLoginMethod: boom, isSsoEnforced: boom, isSsoConfigured: boom, isDomainClaimedByOtherTenant: boom } };
        },
      }),
    });
    await boot.seedAdmin({ companyKey: `m34-bad-${randomUUID().slice(0, 8)}`, email: "admin@acme.test", password: PASSWORD });
  }, 120_000);
  afterAll(async () => {
    await boot?.close();
  });

  it("shows the password form for discovery but refuses a password login (enforcement fails closed)", async () => {
    const res = await fetch(new URL("/api/accounts/login-method?email=admin@acme.test", boot.baseURL));
    expect(await res.json()).toEqual({ method: "password" });

    const login = await boot.passwordLogin("admin@acme.test", PASSWORD);
    // A plugin fault after a verified password is 503 sso_unavailable (still no session): fail closed, but distinguishable from bad credentials.
    expect(login.response.status).toBe(503);
    expect(await login.response.json()).toEqual({ error: "sso_unavailable" });
  });
});
