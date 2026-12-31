// lexlegis law (high level): the host's audit emission at the HTTP edge (docs/tenant-guides/audit-export.md).
// The REAL accounts HTTP server runs on a loopback socket with the REAL PluginAuditEmitter in front of a model plugin sink, next to a control
// server with the same use cases and NO emitter. Every action sends one request to both. Sessions are cookies: admin and member of tenant A,
// admin of tenant B, a bad token and none. The routes are real state-changing routes that authenticate through the session resolver, plus reads and an unknown route.
// DELETE api-keys answers 204 for an admin and 403 for a member, so success and denied events come from a real route (the other routes answer 5xx through their unexercised use cases).
// The plugin sink is in one of five modes: stores, throws, returns ok:false, hangs forever, or is slow. The emitter wrapper is optionally broken (throws).
// Properties:
//  - each authenticated state-changing request produces exactly one event, with the session's tenant and actor, a normalised action
//    (or auth.logout when a sign-out succeeded), the status the client actually received and the outcome derived from it;
//  - the event's `occurredAt` lies between the moment the client sent the request and the moment it had the answer (the request start, not the end);
//  - GET requests (but the two GitHub App callbacks, which name their own explicit event, with the status the client saw), unauthenticated requests, bad sessions and unknown routes produce no event;
//  - the response (status, body, content-type, set-cookie) is identical with and without the emitter, whatever the plugin does;
//  - a secret planted in the body, query string, an authorization header, a second cookie or the session cookie never appears in any event;
//  - at most 32 sink calls are ever in flight (a hung plugin cannot pile up work);
//  - the plugin only ever receives an event for the tenant whose session made the request.
import { request } from "node:http";
import type { AddressInfo } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditEvent } from "@knowhow/tier1-ports";

import { createAccountsServer } from "../packages/accounts/src/adapters/http/accounts-http-server.ts";
import { buildDeps } from "../packages/accounts/src/adapters/http/http-test-support.ts";
import { PluginAuditEmitter } from "../packages/accounts/src/app/plugin-audit-emitter.ts";
import { ForbiddenError } from "../packages/accounts/src/domain/errors.ts";
import { eventOutcome, normaliseAuditAction } from "../packages/accounts/src/domain/audit-event.ts";

const UUIDS = ["3f2a9c1e-8b7d-4e5f-9a10-1234567890ab", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"];
const SESSIONS = {
  adminA: { token: "tok-admin-a", s: { ok: true, userId: "uA1", tenantId: "tenant-a", role: "admin", sessionId: "sess-1" } },
  memberA: { token: "tok-member-a", s: { ok: true, userId: "uA2", tenantId: "tenant-a", role: "member", sessionId: "sess-2" } },
  adminB: { token: "tok-admin-b", s: { ok: true, userId: "uB1", tenantId: "tenant-b", role: "admin", sessionId: "sess-3" } },
} as const;
type Who = keyof typeof SESSIONS | "bad" | "none";
const WHO: Who[] = ["adminA", "memberA", "adminB", "bad", "none"];
// [method, path template, authenticates through the session resolver]
const ROUTES = [
  ["DELETE", "/api/accounts/api-keys/{id}", true],
  ["PATCH", "/api/accounts/members/{id}/role", true],
  ["DELETE", "/api/accounts/members/{id}", true],
  ["POST", "/api/accounts/members/invite", true],
  ["POST", "/api/accounts/conflicts/{id}/dismiss", true],
  ["POST", "/api/accounts/sso-config", true],
  ["POST", "/api/accounts/logout", true],
  ["GET", "/api/accounts/session", true],
  ["GET", "/api/accounts/members", true],
  ["GET", "/api/accounts/api-keys", true],
  ["GET", "/api/accounts/github/manifest-callback", true],
  ["GET", "/api/accounts/github/setup-callback", true],
  ["GET", "/api/accounts/github/connections", true],
  ["HEAD", "/api/accounts/session", false],
  ["OPTIONS", "/api/accounts/api-keys/{id}", false],
  ["POST", "/api/accounts/does/not/exist", false],
] as const;
const MODES = ["store", "throw", "notOk", "hang", "slow"] as const;
type Mode = (typeof MODES)[number];
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
// The only GETs that change state: they name their own event, because the edge hook never listens to a GET.
const EXPLICIT_GET: Record<string, string> = {
  "/api/accounts/github/manifest-callback": "integrations.github_app.manifest_callback",
  "/api/accounts/github/setup-callback": "integrations.github_app.setup_callback",
};
// A GitHub App connection that always succeeds, so the callbacks answer 302 and are recorded.
const GITHUB_STUB = {
  completeAccountGithubManifest: { execute: async () => ({ installUrl: "https://github.com/apps/x/installations/new" }) },
  completeAccountGithubInstall: { execute: async () => ({}) },
  listAccountGithubConnections: { execute: async () => [] },
  flags: { app: true, pat: true },
};

interface Sent { who: Who; method: string; path: string; authenticates: boolean; planted: string }

class AuditEmissionLaw extends Law {
  mode: Mode = "store";
  emitterThrows = false;
  recorded: AuditEvent[] = [];
  sinkTenants: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  planted: string[] = [];
  violations: string[] = [];
  n = 0;
  closers: Array<() => Promise<void>> = [];
  withBase = "";
  controlBase = "";
  restore: Array<() => void> = [];

  override runs() { return 30; }
  override maxActions() { return 14; }

  private async serve(withAudit: boolean): Promise<string> {
    const resolveSession = { execute: async ({ token }: { token: string }) => Object.values(SESSIONS).find((x) => x.token === token)?.s ?? { ok: false } };
    const audit = withAudit
      ? {
          emitter: (() => {
            const real = new PluginAuditEmitter({
              sink: {
                record: async ({ tenantId, events }) => {
                  const mode = this.mode; // the mode at the time of THIS call: it changes between actions
                  this.sinkTenants.push(tenantId);
                  this.inFlight++;
                  this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
                  try {
                    if (mode === "throw") throw new Error("plugin exploded");
                    if (mode === "notOk") return { ok: false as const, reason: "unavailable" as const };
                    if (mode === "hang") return await new Promise<never>(() => undefined);
                    if (mode === "slow") for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // slow = several loop turns; no clock is under test here
                    void events;
                    return { ok: true as const };
                  } finally {
                    if (mode !== "hang") this.inFlight--;
                  }
                },
              },
              warn: () => undefined,
            });
            return { emit: (e: AuditEvent) => { this.recorded.push(e); real.emit(e); if (this.emitterThrows) throw new Error("emitter exploded"); } };
          })(),
          admin: {} as never,
        }
      : undefined;
    const open = { tryConsume: () => true };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: resolveSession as never,
        logout: { execute: async () => undefined } as never,
        // A revoke that succeeds for an admin (204) and is refused for a member (403), so the success and denied outcomes are reached through a real route.
        revokeAccountApiKey: { execute: async ({ actingRole }: { actingRole: string }) => { if (actingRole !== "admin") throw new ForbiddenError("manage", "ApiKey"); } } as never,
        projects: { github: GITHUB_STUB } as never,
        trustedProxyHops: 0,
        rateLimiters: { authIp: open, authEmail: open, auditTenant: open, ssoConfigTenant: open, inviteTenant: open },
        ...(audit && { audit }),
      }),
    );
    await new Promise<void>((r) => server.server.listen(0, "127.0.0.1", r));
    this.closers.push(async () => { server.server.closeAllConnections(); await server.close(); });
    return `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  }

  async given() {
    this.mode = "store"; this.emitterThrows = false; this.recorded = []; this.sinkTenants = []; this.inFlight = 0; this.maxInFlight = 0;
    this.planted = []; this.violations = []; this.n = 0; this.closers = [];
    for (const k of ["warn", "error", "info"] as const) {
      const orig = console[k];
      console[k] = () => undefined;
      this.restore.push(() => { console[k] = orig; });
    }
    this.withBase = await this.serve(true);
    this.controlBase = await this.serve(false);
  }
  async afterRun() {
    for (const close of this.closers) await close();
    for (const r of this.restore) r();
    this.restore = [];
  }

  private async send(base: string, s: Sent): Promise<{ status: number; body: string; type: string | undefined; cookie: string | undefined }> {
    const sessionToken = s.who === "none" ? undefined : s.who === "bad" ? "tok-bad" : SESSIONS[s.who].token;
    const cookie = [sessionToken && `knowhow_session=${sessionToken}`, `other=${s.planted}`].filter(Boolean).join("; ");
    const body = SAFE.has(s.method) ? undefined : JSON.stringify({ planted: s.planted, role: "member", email: "x@acme.test" });
    return await new Promise((resolve, reject) => {
      const req = request(`${base}${s.path}?q=${s.planted}`, { method: s.method, headers: { cookie, authorization: `Bearer ${s.planted}`, "x-api-key": s.planted, "content-type": "application/json", ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), type: res.headers["content-type"], cookie: String(res.headers["set-cookie"] ?? "") }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  /** Waits until the emitter has seen `count` events, then two more turns so a surplus event would also have landed. */
  private async settle(count: number) {
    const deadline = Date.now() + 1000;
    while (this.recorded.length < count && Date.now() < deadline) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  }

  actions() {
    const send = action("send", { who: Gen.choice(WHO), route: Gen.choice(ROUTES), uuid: Gen.choice(UUIDS), mode: Gen.choice([...MODES]), brokenEmitter: Gen.bool() }, async ({ who, route, uuid, mode, brokenEmitter }) => {
      this.mode = mode;
      this.emitterThrows = brokenEmitter;
      const [method, template, authenticates] = route;
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const s: Sent = { who, method, path: template.replace("{id}", uuid), authenticates, planted };
      const before = this.recorded.length;

      const t0 = Date.now();
      const got = await this.send(this.withBase, s);
      const t1 = Date.now();
      const control = await this.send(this.controlBase, s);
      const mutating = !SAFE.has(method);
      const session = who === "adminA" || who === "memberA" || who === "adminB" ? SESSIONS[who].s : undefined;
      const explicitGet = EXPLICIT_GET[s.path];
      const expected = session !== undefined && (mutating || explicitGet !== undefined) && authenticates ? 1 : 0;
      await this.settle(before + expected);
      const added = this.recorded.slice(before);
      const label = `${who} ${method} ${s.path} (${mode}${brokenEmitter ? ", broken emitter" : ""})`;

      if (added.length !== expected) this.violations.push(`${label}: ${added.length} events, expected ${expected}`);
      if (expected === 1 && added[0] && session) {
        const e = added[0];
        const { action: act, targetIds } = normaliseAuditAction(method, s.path);
        const wantAction = explicitGet ?? (method === "POST" && s.path.endsWith("/logout") && got.status === 204 ? "auth.logout" : act);
        // The event carries the moment the request began: after the client sent it and before the client had the answer.
        const at = Date.parse(e.occurredAt);
        if (Number.isNaN(at) || at < t0 || at > t1) this.violations.push(`${label}: occurredAt ${e.occurredAt} outside the request window ${new Date(t0).toISOString()}..${new Date(t1).toISOString()}`);
        if (e.tenantId !== session.tenantId) this.violations.push(`${label}: tenant ${e.tenantId}`);
        if (e.actor.userId !== session.userId || e.actor.role !== session.role) this.violations.push(`${label}: actor ${JSON.stringify(e.actor)}`);
        if (e.action !== wantAction) this.violations.push(`${label}: action ${e.action}, expected ${wantAction}`);
        if (e.status !== got.status || e.outcome !== eventOutcome(got.status)) this.violations.push(`${label}: status/outcome ${e.status}/${e.outcome}, client saw ${got.status}`);
        if (wantAction === act && explicitGet === undefined && JSON.stringify(e.targetIds) !== JSON.stringify(targetIds)) this.violations.push(`${label}: targetIds ${JSON.stringify(e.targetIds)}`);
      }
      if (JSON.stringify([got.status, got.body, got.type, got.cookie]) !== JSON.stringify([control.status, control.body, control.type, control.cookie])) {
        this.violations.push(`${label}: response differs with the emitter: ${got.status} ${got.body} vs ${control.status} ${control.body}`);
      }
    });
    // A hung plugin under load: every request still gets its answer, every event is emitted, but the sink is never asked for more than 32 at once.
    const burst = action("burst", { count: Gen.int(33, 45), who: Gen.choice(["adminA", "adminB"] as const) }, async ({ count, who }) => {
      this.mode = "hang";
      const before = this.recorded.length;
      for (let i = 0; i < count; i++) {
        const got = await this.send(this.withBase, { who, method: "DELETE", path: `/api/accounts/api-keys/${UUIDS[0]}`, authenticates: true, planted: `PLANTED-BURST-${++this.n}` });
        if (got.status === 0) this.violations.push("burst request got no answer");
      }
      await this.settle(before + count);
      if (this.recorded.length - before !== count) this.violations.push(`burst of ${count} emitted ${this.recorded.length - before} events`);
    });
    return [send, burst];
  }

  check(c: C) {
    const text = JSON.stringify(this.recorded);
    for (const p of this.planted) if (text.includes(p)) this.violations.push(`planted secret ${p} reached an event`);
    for (const t of Object.values(SESSIONS).map((x) => x.token)) if (text.includes(t)) this.violations.push("a session token reached an event");
    if (text.includes("sess-")) this.violations.push("a session id reached an event");
    if (this.maxInFlight > 32) this.violations.push(`${this.maxInFlight} sink calls in flight`);
    for (const t of this.sinkTenants) if (t !== "tenant-a" && t !== "tenant-b") this.violations.push(`sink received tenant ${t}`);
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditEmissionLaw());
