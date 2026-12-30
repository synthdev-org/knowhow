// M33 - the open server with NO SSO plugin: boots, migrates, and behaves exactly like a password-only server.
// KNOWHOW_SSO_PLUGIN unset means loadSsoPlugin never imports anything and the no-op ports answer. Real Postgres,
// real HTTP, public entry points only (rule-testing rule 8).
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bootWithSso, type SsoBoot } from "./support/sso-boot-harness.js";

describe("M33 no SSO plugin - password-only behaviour is unchanged", () => {
  let boot: SsoBoot;
  const url = (path: string) => new URL(path, boot.baseURL);

  beforeAll(async () => {
    boot = await bootWithSso({ module: null });
    await boot.seedAdmin({ companyKey: "m33-co", email: "admin@acme.test", password: "correct horse battery" });
  }, 120_000);

  afterAll(async () => {
    await boot?.close();
  });

  it("loads no plugin and runs no plugin migrations", async () => {
    expect(boot.loaded.plugin).toBeNull();
    expect(boot.loaded.migrations).toEqual([]);
    expect(boot.counters).toEqual([JSON.stringify(["load", { outcome: "none" }])]);
    const { rows } = await boot.pool.query("SELECT 1 FROM schema_migrations WHERE module = 'enterprise-sso'");
    expect(rows).toHaveLength(0);
  });

  it("is ready", async () => {
    expect((await fetch(url("/ready"))).status).toBe(200);
  });

  it("answers password for any email, including an address on a would-be SSO domain", async () => {
    for (const email of ["admin@acme.test", "anyone@example.com"]) {
      const res = await fetch(url(`/api/accounts/login-method?email=${encodeURIComponent(email)}`));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ method: "password" });
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("logs in with the password and the session resolves", async () => {
    const { response, cookie } = await boot.passwordLogin("admin@acme.test", "correct horse battery");

    expect(response.status).toBe(200);
    const session = await fetch(url("/api/accounts/session"), { headers: { cookie: cookie! } });
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ role: "admin" });
  });

  it("still rejects a wrong password with the one uniform 401", async () => {
    expect((await boot.passwordLogin("admin@acme.test", "nope nope nope")).response.status).toBe(401);
  });

  it("answers 404 audit_unavailable on the audit routes and registers nothing for audit", async () => {
    const { cookie } = await boot.passwordLogin("admin@acme.test", "correct horse battery");

    const res = await fetch(url("/api/accounts/audit/events"), { headers: { cookie: cookie! } });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "audit_unavailable" });
    expect(boot.hostCounters.filter((c) => c.includes("audit"))).toEqual([]);
  });

  it("reports SSO as unavailable and refuses config writes with 404 sso_unavailable", async () => {
    const { cookie } = await boot.passwordLogin("admin@acme.test", "correct horse battery");
    const read = await fetch(url("/api/accounts/sso-config"), { headers: { cookie: cookie! } });
    expect(await read.json()).toEqual({ config: null, available: false, redirectUri: boot.redirectUri });

    const write = await fetch(url("/api/accounts/sso-config"), {
      method: "POST",
      headers: { cookie: cookie!, "content-type": "application/json" },
      body: JSON.stringify({ issuer: "https://idp.test", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.test" }),
    });
    expect(write.status).toBe(404);
    expect(await write.json()).toEqual({ error: "sso_unavailable" });
  });

  it("bounces a callback to the login page with a generic error and sets no session", async () => {
    const res = await fetch(url("/api/accounts/sso/callback?code=c&state=s"), { redirect: "manual" });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("knowhow_session="))).toBe(false);
  });
});
