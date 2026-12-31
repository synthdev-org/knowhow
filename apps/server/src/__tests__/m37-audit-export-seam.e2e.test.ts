// M37 - the audit seam end to end with the in-memory fixture facet standing in for the enterprise package.
// Proves, over real HTTP against a real Postgres: every authenticated state-changing request becomes one event in the plugin's store with
// the session's tenant and actor; sign-in, SSO sign-in, sign-out and export are explicit events; the admin routes read it back (JSON page and
// NDJSON export) for admins only; a throwing or hanging plugin changes no response; and with no audit facet nothing is registered and the
// routes answer 404. Public entry points only (rule-testing rule 8).
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bootWithSso, cookiePairs, type SsoBoot } from "./support/sso-boot-harness.js";
import { createFixtureAudit, createFixtureModule, FIXTURE_GOOD_CODE, type FixtureAudit } from "./support/sso-fixture-plugin.js";

const PASSWORD = "correct horse battery";
const json = { "content-type": "application/json" };
const SSO_BODY = { issuer: "https://idp.fixture.test", clientId: "cid", clientSecret: "TOP-SECRET-VALUE", allowedEmailDomain: "acme.test" };

/** Polls until the predicate holds (emission is after the response, so an event lands a moment later). */
async function eventually<T>(read: () => T, ok: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const v = read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("M37 audit seam with a fixture facet", () => {
  let boot: SsoBoot;
  let audit: FixtureAudit;
  let tenantId: string;
  let adminCookie: string;
  let memberCookie: string;
  const url = (path: string) => new URL(path, boot.baseURL);
  const api = (method: string, path: string, body?: unknown, cookie = adminCookie) =>
    fetch(url(path), { method, redirect: "manual", headers: { cookie, ...json }, body: body === undefined ? undefined : JSON.stringify(body) });
  const actions = () => audit.events.map((e) => e.action);

  beforeAll(async () => {
    audit = createFixtureAudit();
    boot = await bootWithSso({ module: createFixtureModule({}, { audit }) });
    tenantId = await boot.seedAdmin({ companyKey: `m37-${randomUUID().slice(0, 8)}`, email: "admin@acme.test", password: PASSWORD });
    await boot.seedMember({ tenantId, email: "member@acme.test", password: PASSWORD });
    adminCookie = (await boot.passwordLogin("admin@acme.test", PASSWORD)).cookie!;
    memberCookie = (await boot.passwordLogin("member@acme.test", PASSWORD)).cookie!;
  }, 120_000);

  afterAll(async () => {
    await boot?.close();
  });

  it("recorded both sign-ins as auth.login events with the session's tenant and the right role", async () => {
    await eventually(() => audit.events.length, (n) => n >= 2);

    const logins = audit.events.filter((e) => e.action === "auth.login");
    expect(logins.map((e) => e.actor.role).sort()).toEqual(["admin", "member"]);
    expect(logins.every((e) => e.tenantId === tenantId && e.outcome === "success" && e.status === 200)).toBe(true);
  });

  it("records an admin config write as one event with a normalised action, and the secret nowhere", async () => {
    const before = audit.events.length;
    expect((await api("POST", "/api/accounts/sso-config", SSO_BODY)).status).toBe(201);

    await eventually(() => audit.events.length, (n) => n > before);

    const added = audit.events.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ action: "POST /api/accounts/sso-config", outcome: "success", status: 201, tenantId, actor: { role: "admin" }, targetIds: [] });
    expect(JSON.stringify(audit.events)).not.toContain("TOP-SECRET-VALUE");
  });

  it("records a refused request from a member as denied", async () => {
    const before = audit.events.length;
    expect((await api("PUT", "/api/accounts/sso-config", SSO_BODY, memberCookie)).status).toBe(403);

    await eventually(() => audit.events.length, (n) => n > before);

    expect(audit.events.at(-1)).toMatchObject({ action: "PUT /api/accounts/sso-config", outcome: "denied", status: 403, actor: { role: "member" } });
  });

  it("records nothing for reads", async () => {
    const before = audit.events.length;
    await api("GET", "/api/accounts/sso-config");
    await api("GET", "/api/accounts/session");
    // Sentinel: events land in order, so once the member's refused write is recorded any event the reads would have caused is already there.
    await api("PUT", "/api/accounts/sso-config", SSO_BODY, memberCookie);
    await eventually(() => audit.events.length, (n) => n > before);

    expect(audit.events.slice(before).map((e) => e.action)).toEqual(["PUT /api/accounts/sso-config"]);
  });

  it("shows an admin PUT in GET events, newest data included, scoped to the session's tenant", async () => {
    expect((await api("PUT", "/api/accounts/sso-config", SSO_BODY)).status).toBe(200);
    await eventually(() => actions().filter((a) => a === "PUT /api/accounts/sso-config").length, (n) => n >= 2);

    const res = await api("GET", `/api/accounts/audit/events?limit=1000&tenantId=${randomUUID()}`);
    const body = (await res.json()) as { events: Array<{ action: string; tenantId: string }> };

    expect(res.status).toBe(200);
    expect(body.events.map((e) => e.action)).toContain("PUT /api/accounts/sso-config");
    expect(body.events.every((e) => e.tenantId === tenantId)).toBe(true);
  });

  it("pages with a cursor and rejects a bad cursor with 400", async () => {
    const first = (await (await api("GET", "/api/accounts/audit/events?limit=2")).json()) as { events: unknown[]; nextCursor?: string };

    expect(first.events).toHaveLength(2);
    expect(first.nextCursor).toBeDefined();
    expect((await api("GET", `/api/accounts/audit/events?limit=2&cursor=${first.nextCursor}`)).status).toBe(200);
    expect((await api("GET", "/api/accounts/audit/events?cursor=-5")).status).toBe(400);
  });

  it("exports NDJSON, one event per line, and records the export itself", async () => {
    const res = await api("GET", "/api/accounts/audit/events/export.ndjson");
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { action: string });

    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    expect(lines.length).toBeGreaterThanOrEqual(5);
    await eventually(() => actions(), (a) => a.includes("audit.export"));
    expect(actions().filter((a) => a === "audit.export")).toHaveLength(1);
  });

  it("keeps every audit route admin-only: a member gets 403 and the plugin is never asked", async () => {
    for (const [m, p] of [["GET", "/api/accounts/audit/events"], ["GET", "/api/accounts/audit/events/export.ndjson"], ["GET", "/api/accounts/audit/siem"], ["GET", "/api/accounts/audit/retention"], ["GET", "/api/accounts/audit/status"]]) {
      expect((await api(m!, p!, undefined, memberCookie)).status).toBe(403);
    }
    expect((await fetch(url("/api/accounts/audit/events"))).status).toBe(401);
  });

  it("serves retention and status through the plugin", async () => {
    expect((await api("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(200);
    expect(await (await api("GET", "/api/accounts/audit/retention")).json()).toEqual({ days: 90, isDefault: false });
    expect(await (await api("GET", "/api/accounts/audit/status")).json()).toEqual({ backlog: 0, parkedRanges: 0 });
    expect((await api("PUT", "/api/accounts/audit/retention", { days: 5 })).status).toBe(400);
  });

  it("records an SSO sign-in as auth.sso_login, and a sign-out as auth.logout (one event, not two)", async () => {
    const email = "ann@acme.test";
    const discovery = await fetch(url(`/api/accounts/login-method?email=${email}`));
    const { startUrl } = (await discovery.json()) as { startUrl: string };
    const state = new URL(startUrl).searchParams.get("state")!;
    const binding = Object.entries(cookiePairs(discovery)).map(([k, v]) => `${k}=${v}`).join("; ");
    const callback = await fetch(url(`/api/accounts/sso/callback?code=${FIXTURE_GOOD_CODE}&state=${state}`), { redirect: "manual", headers: { cookie: binding } });
    expect(callback.status).toBe(302);
    await eventually(() => actions(), (a) => a.includes("auth.sso_login"));

    const sso = audit.events.find((e) => e.action === "auth.sso_login")!;
    expect(sso).toMatchObject({ outcome: "success", status: 302, tenantId, actor: { role: "member" } });

    const before = audit.events.length;
    const session = `knowhow_session=${cookiePairs(callback).knowhow_session}`;
    expect((await api("POST", "/api/accounts/logout", undefined, session)).status).toBe(204);
    await api("PUT", "/api/accounts/sso-config", SSO_BODY, memberCookie); // sentinel, as above
    await eventually(() => audit.events.length, (n) => n >= before + 2);
    expect(audit.events.slice(before).map((e) => e.action)).toEqual(["auth.logout", "PUT /api/accounts/sso-config"]);
  });

  it("scrapes host counters: sent events counted, none dropped", async () => {
    expect(boot.hostCounters).toContain(JSON.stringify(["knowhow.accounts.audit.emit", { outcome: "sent" }]));
    expect(boot.hostCounters.filter((c) => c.includes('"dropped"'))).toEqual([]);
    expect(boot.hostCounters).toContain(JSON.stringify(["knowhow.accounts.audit.export", { outcome: "ok" }]));
  });

  it("a throwing sink changes no response and is counted as failed", async () => {
    audit.recordMode = "throw";
    const res = await api("PUT", "/api/accounts/sso-config", SSO_BODY);

    expect(res.status).toBe(200);
    await eventually(() => boot.hostCounters, (c) => c.includes(JSON.stringify(["knowhow.accounts.audit.emit", { outcome: "failed" }])));
    expect(boot.hostCounters).toContain(JSON.stringify(["knowhow.accounts.audit.emit", { outcome: "failed" }]));
  });

  it("a hanging sink does not delay the response", async () => {
    audit.recordMode = "hang";
    const startedAt = Date.now();
    const res = await api("PUT", "/api/accounts/sso-config", SSO_BODY);

    expect(res.status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    audit.recordMode = "ok";
  });
});

describe("M37 a plugin without an audit facet", () => {
  let boot: SsoBoot;
  let adminCookie: string;

  beforeAll(async () => {
    boot = await bootWithSso({ module: createFixtureModule() });
    await boot.seedAdmin({ companyKey: `m37-bare-${randomUUID().slice(0, 8)}`, email: "admin@acme.test", password: PASSWORD });
    adminCookie = (await boot.passwordLogin("admin@acme.test", PASSWORD)).cookie!;
  }, 120_000);

  afterAll(async () => {
    await boot?.close();
  });

  it("answers 404 audit_unavailable on every audit route and still serves everything else", async () => {
    for (const [m, p] of [["GET", "/api/accounts/audit/events"], ["GET", "/api/accounts/audit/events/export.ndjson"], ["PUT", "/api/accounts/audit/retention"], ["GET", "/api/accounts/audit/status"]]) {
      const res = await fetch(new URL(p!, boot.baseURL), { method: m!, headers: { cookie: adminCookie, ...json } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "audit_unavailable" });
    }
    const write = await fetch(new URL("/api/accounts/sso-config", boot.baseURL), { method: "POST", headers: { cookie: adminCookie, ...json }, body: JSON.stringify(SSO_BODY) });
    expect(write.status).toBe(201);
  });

  it("emits and counts nothing", async () => {
    // No sentinel exists without a plugin: yield a bounded number of loop turns, then assert the absence.
    for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));

    expect(boot.hostCounters.filter((c) => c.includes("audit"))).toEqual([]);
  });
});
