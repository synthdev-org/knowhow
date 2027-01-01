// lexlegis law (high level, whole seam): the host side of audit export end to end (docs/tenant-guides/audit-export.md).
// The REAL accounts HTTP server runs on a loopback socket with the REAL PluginAuditEmitter (budget 30 ms, 32 slots), the REAL guardAuditAdmin and a REAL
// token-bucket limiter on the audit routes (clock moved by an action), in front of ONE fake plugin whose sink and management port keep a per-tenant store.
// Next to it runs a control server with the same use cases and NO audit facet. Three tenants (admin and member in two, one admin in the third), a login
// that mints sessions, a logout that revokes them, and bad or missing tokens. The plugin changes behaviour between actions: sink stores, throws, rejects,
// answers ok:false, answers garbage, or stays pending until an action settles it; the management port answers, is down, throws, rejects, hangs, or garbles.
// Actions: ordinary calls over every audited route class (with bad JSON, oversized bodies, huge query strings, non-ASCII and dot-segment paths), a concurrent
// burst from several tenants, a burst of 40 into a hung sink, a client that goes away mid-request, a logout racing an in-flight request, a client that
// leaves mid-export, a client that leaves during the export's session lookup, a client that leaves before the logout, login or export answer, the rate-limit clock, a real-time wait, and settling the pending sink calls.
// Properties:
//  - every authenticated state-changing request (and every audit.export, auth.login (a password sign-in, an invite-link join, a registration or an accepted invitation, each a sign-in that sets a session cookie; a refused attempt yields none), auth.logout) yields exactly one event with the session's tenant and
//    actor, a closed-set action, and the status and outcome the client actually saw (0 and failed when it went away); nothing else yields one;
//  - each emitted event is counted exactly once as sent | failed | timeout | dropped, a dropped event never reaches the plugin and no event reaches it twice;
//  - at most 32 sink calls are ever in flight, and a burst into a hung sink delivers exactly the free slots and drops the rest;
//  - a request is answered while the sink call is still pending (plugin mode never decides the response), and with and without the facet GET /activity,
//    GET /session and every read answer identically;
//  - no body, query string, header, cookie, session token or plugin secret reaches an event;
//  - a member is refused (403) and the nobody is refused (401) on every audit route, the tenant the plugin sees is the session's, a refused caller draws
//    nothing from the rate bucket and an admin of another tenant never sees these events, through the list or the export;
//  - the rate-limit bucket grants exactly what the integer model grants, whatever the clock does, and a request refused for its input (bad JSON, too big, invalid) draws nothing;
//  - a garbled reply from the management port is a clean 503 `audit_unavailable` before any export header, never a 500 or a half-written 200;
//  - a state-changing request whose client leaves before the session resolves still yields exactly one event (status 0, failed) for that session once it does;
//  - a client that leaves while the export's session is looked up ends the handler as aborted, draws no token and calls no plugin; one that leaves before the answer yields exactly one event
//    for the request: logout is the route's own action with status 0 (the explicit auth.logout it still reaches is dropped), login is its own auth.login, an export not yet started none;
//  - a plugin that lists an event of another tenant is a 503 on the list and the export, and none of it reaches a response;
//  - after everything settles, what each tenant lists is exactly what the plugin was handed for that tenant.
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditAdminPort, AuditEvent, StoredAuditEvent } from "@knowhow/tier1-ports";

import { createAccountsServer } from "../packages/accounts/src/adapters/http/accounts-http-server.ts";
import { buildDeps } from "../packages/accounts/src/adapters/http/http-test-support.ts";
import { TokenBucketRateLimiter } from "../packages/accounts/src/adapters/http/rate-limiter.ts";
import { guardAuditAdmin } from "../packages/accounts/src/app/audit-admin-guard.ts";
import { PluginAuditEmitter } from "../packages/accounts/src/app/plugin-audit-emitter.ts";
import { ForbiddenError, InstallClaimedError } from "../packages/accounts/src/domain/errors.ts";
import { eventOutcome, normaliseAuditAction } from "../packages/accounts/src/domain/audit-event.ts";

const UUIDS = ["3f2a9c1e-8b7d-4e5f-9a10-1234567890ab", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"];
const USERS = {
  a1: { tenantId: "tenant-1", role: "admin" },
  m1: { tenantId: "tenant-1", role: "member" },
  a2: { tenantId: "tenant-2", role: "admin" },
  m2: { tenantId: "tenant-2", role: "member" },
  a3: { tenantId: "tenant-3", role: "admin" },
} as const;
type User = keyof typeof USERS;
const USER_IDS = Object.keys(USERS) as User[];
type Who = User | "bad" | "none";
const WHO: Who[] = [...USER_IDS, "bad", "none"];
const TENANTS = ["tenant-1", "tenant-2", "tenant-3"];
const A = "/api/accounts";
const P = `${A}/audit`;
const ACCESS_STORE = ["store", "store", "store", "throw", "reject", "notOk", "garbage", "gate"] as const;
type SinkMode = (typeof ACCESS_STORE)[number];
const ADMIN_MODES = ["ok", "ok", "ok", "down", "throw", "reject", "hang", "garbled", "refuses", "foreignTenantEvents"] as const;
type AdminMode = (typeof ADMIN_MODES)[number];
// The host holds a stored event to the seam: the actor is a UUID, so each model user has a fixed one.
const uid = (user: string): string => `00000000-0000-4000-8000-${Buffer.from(user).toString("hex").padStart(12, "0")}`;
const CAP = 32;
const BUDGET = 30;
const TOKEN_MS = 3_600_000; // the shipped refill: one token per hour
// One limiter object backs both the write and the export bucket here, so the model below is one bucket (that they are separate buckets is pinned by audit_admin_routes); reads draw from an open read bucket.
// A burst of 5, not the shipped 20 (audit-default-budgets.test.ts pins that), so a run of refused or unmetered calls empties the bucket.
const BUCKET_TOKENS = 5;
const BUCKET_MAX = BUCKET_TOKENS * TOKEN_MS;

// key: [method, path template, kind]
// kind: revoke = state-changing app route; draws = audit route that draws from the tenant bucket; read = audit read; safe = other safe route; none = no session use
const ROUTES = {
  revoke: ["DELETE", `${A}/api-keys/{id}`, "revoke"],
  logout: ["POST", `${A}/logout`, "logout"],
  login: ["POST", `${A}/login`, "login"],
  join: ["POST", `${A}/join`, "login"],
  register: ["POST", `${A}/register`, "login"],
  accept: ["POST", `${A}/invitations/accept`, "login"],
  unknownPost: ["POST", `${A}/does/not/exist`, "none"],
  session: ["GET", `${A}/session`, "safe"],
  activity: ["GET", `${A}/activity`, "safe"],
  head: ["HEAD", `${A}/session`, "safe"],
  options: ["OPTIONS", `${A}/api-keys/{id}`, "safe"],
  events: ["GET", `${P}/events`, "read"],
  export: ["GET", `${P}/events/export.ndjson`, "export"],
  siemGet: ["GET", `${P}/siem`, "read"],
  siemPut: ["PUT", `${P}/siem`, "draws"],
  siemDel: ["DELETE", `${P}/siem`, "draws"],
  siemTest: ["POST", `${P}/siem/test`, "draws"],
  retGet: ["GET", `${P}/retention`, "read"],
  retPut: ["PUT", `${P}/retention`, "draws"],
  status: ["GET", `${P}/status`, "read"],
  wrongMethod: ["POST", `${P}/events`, "none"],
  unknownAudit: ["GET", `${P}/nothing/here`, "none"],
} as const;
type RouteKey = keyof typeof ROUTES;
const ROUTE_KEYS = Object.keys(ROUTES) as RouteKey[];
const VARIANTS = ["plain", "plain", "plain", "badJson", "bigBody", "longQuery", "nonAscii", "dotSegments", "badInput"] as const;
type Variant = (typeof VARIANTS)[number];
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
// Scenarios are (route, variant) pairs that make sense, so a rare variant is not diluted by routes that ignore it; admins are over-represented on the audit routes.
const BODY_ROUTES: RouteKey[] = ["siemPut", "retPut", "login", "join", "register", "accept"];
const scenarios = (routes: RouteKey[]): Array<[RouteKey, Variant]> =>
  routes.flatMap((r) => [
    [r, "plain"] as [RouteKey, Variant], [r, "plain"] as [RouteKey, Variant], [r, "longQuery"] as [RouteKey, Variant], [r, "nonAscii"] as [RouteKey, Variant], [r, "dotSegments"] as [RouteKey, Variant],
    ...(BODY_ROUTES.includes(r) ? ([[r, "badJson"], [r, "bigBody"]] as Array<[RouteKey, Variant]>) : []),
    ...(r === "siemPut" || r === "retPut" || r === "events" || r === "export" ? ([[r, "badInput"]] as Array<[RouteKey, Variant]>) : []),
  ]);
const AUDIT_SCENARIOS = scenarios(["events", "export", "siemGet", "siemPut", "siemDel", "siemTest", "retGet", "retPut", "status", "wrongMethod", "unknownAudit"]);
const APP_SCENARIOS = scenarios(["revoke", "logout", "login", "join", "register", "accept", "unknownPost", "session", "activity", "head", "options"]);
const WHO_AUDIT: Who[] = ["a1", "a1", "a2", "a2", "a3", "m1", "m2", "bad", "none"];
const EVENT_KEYS = new Set(["schemaVersion", "eventId", "occurredAt", "tenantId", "actor", "action", "outcome", "status", "targetIds", "clientIp", "detail"]);
const EXPLICIT = new Set(["auth.login", "auth.sso_login", "auth.logout", "audit.export", "integrations.github_app.manifest_callback", "integrations.github_app.setup_callback"]);

interface Hold { entered: () => void; wait: Promise<void> }
interface Sent { who: Who; routeKey: RouteKey; variant: Variant; uuid: string; password?: string; /** Whether the caller's session was live when the request was sent. */ live: boolean }
interface Got { status: number; body: string; type: string | undefined; cookie: string; failed: boolean }
interface Expect { tenantId: string; userId: string; role: string; explicit?: string; got: Got; path: string; method: string }

class AuditHostSeamLaw extends Law {
  sinkMode: SinkMode = "store";
  private adminModeNow: AdminMode = "ok";
  // A hung plugin call is released when the mode moves on, so its slot in the guard's per-method cap is given back (the cap itself is the guard's own law).
  private hangReleases: Array<() => void> = [];
  get adminMode(): AdminMode { return this.adminModeNow; }
  set adminMode(m: AdminMode) { this.adminModeNow = m; if (m !== "hang") for (const r of this.hangReleases.splice(0)) r(); }
  store: Record<string, StoredAuditEvent[]> = {};
  received: Array<{ tenantId: string; events: AuditEvent[] }> = [];
  recorded: AuditEvent[] = [];
  counted: string[] = [];
  warns = 0;
  gates: Array<(how: "ok" | "reject") => void> = [];
  gateOpen = 0;
  inFlight = 0;
  maxInFlight = 0;
  sessions = new Map<string, { userId: string; tenantId: string; role: "admin" | "member"; sessionId: string }>();
  current: Record<string, string> = {};
  gen = 0;
  sessionGate: { entered: () => void; wait: Promise<void> } | undefined;
  revokeGate: { entered: () => void; wait: Promise<void>; release: () => void } | undefined;
  // Hold the logout use case, the login use case or the first page the plugin lists, so a client can leave while the handler waits on it.
  holds: { logout?: Hold; login?: Hold; list?: Hold } = {};
  /** Plugin list calls and outcomes the export handler counted. */
  listCalls = 0;
  exportOutcomes: string[] = [];
  exportDurations: string[] = [];
  clock = 0;
  bucket: Record<string, number> = {};
  planted: string[] = [];
  responses: string[] = [];
  violations: string[] = [];
  n = 0;
  closers: Array<() => Promise<void>> = [];
  base = "";
  control = "";
  restore: Array<() => void> = [];

  override runs() { return 50; }
  override maxActions() { return 24; }

  // ---- model plugin -------------------------------------------------------------------------------------------------

  private storeEvent(e: AuditEvent) {
    const list = (this.store[e.tenantId] ??= []);
    if (!list.some((x) => x.eventId === e.eventId)) list.push({ ...e, recordedAt: "2026-01-01T00:00:01.000Z" });
  }

  private sink = {
    record: async (input: { tenantId: string; events: AuditEvent[] }) => {
      this.received.push(input);
      const mode = this.sinkMode;
      this.inFlight++;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      try {
        if (mode === "throw") throw new Error("PLANTED-plugin-exploded");
        if (mode === "reject") return await Promise.reject(new Error("PLANTED-plugin-rejected"));
        if (mode === "notOk") return { ok: false as const, reason: "unavailable" as const };
        if (mode === "garbage") return null as never;
        if (mode === "gate") {
          this.gateOpen++;
          const how = await new Promise<"ok" | "reject">((resolve) => this.gates.push(resolve));
          this.gateOpen--;
          if (how === "reject") throw new Error("PLANTED-late-reject");
        }
        for (const e of input.events) this.storeEvent(e);
        return { ok: true as const };
      } finally {
        this.inFlight--;
      }
    },
  };

  private tenantOf(first: unknown) { return typeof first === "string" ? first : (first as { tenantId: string }).tenantId; }

  private admin(): AuditAdminPort {
    const self = this;
    const unavailable = { ok: false, reason: "unavailable" };
    const gate = async (first: unknown, ok: () => unknown, refusal: unknown = unavailable) => {
      self.tenantOf(first);
      const mode = self.adminMode;
      if (mode === "refuses") return refusal;
      if (mode === "throw") throw new Error("PLANTED-admin-exploded");
      if (mode === "reject") return await Promise.reject(new Error("PLANTED-admin-rejected"));
      if (mode === "hang") return await new Promise<unknown>((r) => self.hangReleases.push(() => r(unavailable)));
      if (mode === "down") return unavailable;
      if (mode === "garbled") return { ok: true };
      return ok();
    };
    const siem = (s: string) => ({ url: s, enabled: true, hasSecret: true, hasBearerToken: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" });
    return {
      list: (i: { tenantId: string; cursor?: string; limit: number }) => gate(i, async () => {
        self.listCalls++;
        const hold = self.holds.list;
        if (hold) { hold.entered(); await hold.wait; }
        // A plugin that hands over an event of another tenant: the host must answer 503 and let none of it out.
        if (self.adminMode === "foreignTenantEvents") return { ok: true, events: [{ schemaVersion: 1, eventId: "PLANTED-late-foreign-event", occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01.000Z", tenantId: "tenant-foreign", actor: { userId: "u", role: "admin" }, action: "x", outcome: "success", status: 200, targetIds: [] }] };
        const all = self.store[i.tenantId] ?? [];
        let from = 0;
        if (i.cursor !== undefined) {
          if (!/^c\d+$/.test(i.cursor)) return { ok: false, reason: "invalid_cursor" };
          from = Number(i.cursor.slice(1));
        }
        return { ok: true, events: all.slice(from, from + i.limit), ...(from + i.limit < all.length ? { nextCursor: `c${from + i.limit}` } : {}) };
      }, { ok: false, reason: "invalid_cursor" }),
      getSiem: (t: string) => gate(t, () => ({ ok: true, config: siem("https://siem.example/in") })),
      putSiem: (i: { tenantId: string; url: string }) => gate(i, () => ({ ok: true, config: siem(i.url) }), { ok: false, reason: "invalid" }),
      deleteSiem: (t: string) => gate(t, () => ({ ok: true }), { ok: false, reason: "not_found" }),
      testSiem: (t: string) => gate(t, () => ({ ok: true, status: 204 }), { ok: false, reason: "ssrf_blocked" }),
      getRetention: (t: string) => gate(t, () => ({ ok: true, days: 365, isDefault: true })),
      putRetention: (i: { tenantId: string; days: number | null }) => gate(i, () => ({ ok: true, days: i.days }), { ok: false, reason: "invalid" }),
      status: (t: string) => gate(t, () => ({ ok: true, status: { backlog: 0, parkedRanges: 0 } })),
    } as unknown as AuditAdminPort;
  }

  // ---- servers ------------------------------------------------------------------------------------------------------

  private async serve(withAudit: boolean): Promise<string> {
    const self = this;
    const resolveSession = { execute: async ({ token }: { token: string }) => { if (self.sessionGate) { self.sessionGate.entered(); await self.sessionGate.wait; } const s = self.sessions.get(token); return s ? { ok: true, ...s } : { ok: false }; } };
    const open = { tryConsume: () => true };
    const audit = withAudit
      ? {
          emitter: (() => {
            const real = new PluginAuditEmitter({
              sink: this.sink,
              budgetMs: BUDGET,
              counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && this.counted.push(String(a?.outcome))) } as never,
              warn: () => void this.warns++,
            });
            return { emit: (e: AuditEvent) => { this.recorded.push(e); real.emit(e); } };
          })(),
          admin: guardAuditAdmin(this.admin(), { timeoutMs: 40, testTimeoutMs: 80 }),
        }
      : undefined;
    const limiter = new TokenBucketRateLimiter({ capacity: BUCKET_TOKENS, refillPerSecond: 1 / 3600 }, () => this.clock);
    // Counts every draw the handlers make, so a request can be held to the one draw (or none) the model says it costs.
    const counting = { tryConsume: (key: string) => { self.attempts++; return limiter.tryConsume(key); } };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: resolveSession as never,
        logout: { execute: async ({ sessionId }: { sessionId: string }) => { const hold = self.holds.logout; if (hold) { hold.entered(); await hold.wait; } for (const [t, s] of self.sessions) if (s.sessionId === sessionId) self.sessions.delete(t); } } as never,
        login: {
          execute: async ({ email, password }: { email: string; password: string }) => {
            const hold = self.holds.login;
            if (hold) { hold.entered(); await hold.wait; }
            const user = email.split("@")[0] as User;
            if (!(user in USERS) || password !== "pw") return { ok: false, reason: "unauthenticated" };
            return { ok: true, token: self.mint(user) };
          },
        } as never,
        registerAccount: {
          execute: async ({ adminEmail, adminPassword }: { adminEmail: string; adminPassword: string }) => {
            const user = adminEmail.split("@")[0] as User;
            if (!(user in USERS) || adminPassword !== "pw") throw new InstallClaimedError();
            return { userId: uid(user), tenantId: USERS[user].tenantId };
          },
        } as never,
        acceptInvitation: {
          execute: async ({ token, password }: { token: string; password: string }) => {
            const user = token.split(":")[0] as User;
            if (!(user in USERS) || password !== "pw") return { ok: false, reason: "invalid_or_expired_token" };
            return { ok: true, token: self.mint(user) };
          },
        } as never,
        inviteLink: {
          joinViaInviteLink: {
            execute: async ({ email, password }: { email: string; password: string }) => {
              const user = email.split("@")[0] as User;
              if (!(user in USERS) || password !== "pw") return { ok: false, reason: "invalid_or_expired_link", cause: "unknown" };
              return { ok: true, token: self.mint(user), session: { userId: uid(user), tenantId: USERS[user].tenantId } };
            },
          },
        } as never,
        revokeAccountApiKey: {
          execute: async ({ actingRole }: { actingRole: string }) => {
            if (self.revokeGate) { self.revokeGate.entered(); await self.revokeGate.wait; }
            if (actingRole !== "admin") throw new ForbiddenError("manage", "ApiKey");
          },
        } as never,
        getActivity: { execute: async ({ tenantId, actingRole }: { tenantId: string; actingRole: string }) => ({ generatedAt: "2026-01-01T00:00:00.000Z", syncsInFlight: null, queries: null, indexing: null, llm: null, marker: `${tenantId}/${actingRole}` }) } as never,
        trustedProxyHops: 0,
        meter: { createCounter: (name: string) => ({ add: (n: number, a?: Record<string, string>) => void (name === "knowhow.accounts.audit.export" && n > 0 && self.exportOutcomes.push(String(a?.outcome))) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: (name: string) => ({ record: (_v: number, a?: Record<string, string>) => void (name === "knowhow.accounts.audit.export.duration" && self.exportDurations.push(String(a?.outcome))) }) } as never,
        rateLimiters: { authIp: open, authEmail: open, joinIp: open, auditTenant: counting, auditExportTenant: counting, auditReadTenant: open, auditSiemDeleteTenant: counting, ssoConfigTenant: open, inviteTenant: open },
        ...(audit && { audit }),
      }),
    );
    await new Promise<void>((r) => server.server.listen(0, "127.0.0.1", r));
    this.closers.push(async () => { server.server.closeAllConnections(); await server.close(); });
    return `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  }

  private mint(user: User): string {
    const token = `tok-${user}-${++this.gen}`;
    this.sessions.set(token, { userId: uid(user), tenantId: USERS[user].tenantId, role: USERS[user].role, sessionId: `sess-${user}-${this.gen}` });
    this.current[user] = token;
    return token;
  }

  async given() {
    this.sinkMode = "store"; this.adminMode = "ok"; this.store = {}; this.received = []; this.recorded = []; this.counted = []; this.warns = 0;
    this.gates = []; this.gateOpen = 0; this.inFlight = 0; this.maxInFlight = 0; this.sessions = new Map(); this.current = {}; this.gen = 0; this.revokeGate = undefined; this.sessionGate = undefined; this.holds = {}; this.listCalls = 0; this.exportOutcomes = []; this.exportDurations = [];
    this.clock = 1_700_000_000_000; this.bucket = {}; this.touched = {}; this.planted = []; this.responses = []; this.violations = []; this.n = 0; this.closers = [];
    for (const u of USER_IDS) this.mint(u);
    for (const k of ["warn", "error", "info"] as const) {
      const orig = console[k];
      console[k] = () => undefined;
      this.restore.push(() => { console[k] = orig; });
    }
    this.base = await this.serve(true);
    this.control = await this.serve(false);
  }
  async afterRun() {
    for (const release of this.gates.splice(0)) release("ok");
    this.revokeGate?.release();
    this.sessionGate = undefined;
    for (const close of this.closers) await close();
    for (const r of this.restore.splice(0)) r();
  }

  // ---- wire ---------------------------------------------------------------------------------------------------------

  private tokenOf(who: Who): string | undefined {
    if (who === "none") return undefined;
    if (who === "bad") return "tok-bad";
    return this.current[who];
  }

  private async http(base: string, method: string, path: string, who: Who, planted: string, opts: { body?: string; abortWhen?: () => Promise<void>; rawBody?: boolean; csrf?: boolean } = {}): Promise<Got> {
    const token = this.tokenOf(who);
    const cookie = [token && `knowhow_session=${token}`, `other=${planted}`, opts.csrf && "knowhow_csrf=csrf-1"].filter(Boolean).join("; ");
    const [pathname, query] = path.split("?");
    const full = `${pathname}?${query ? `${query}&` : ""}q=${planted}`;
    return await new Promise<Got>((resolve) => {
      const fail = () => resolve({ status: 0, body: "", type: undefined, cookie: "", failed: true });
      const req = request(`${base}${full}`, {
        method, agent: false,
        headers: { cookie, authorization: `Bearer ${planted}`, "x-api-key": planted, "x-tenant-id": "tenant-3", connection: "close", "content-type": "application/json", ...(opts.csrf && { "x-csrf-token": "csrf-1" }), ...(opts.body !== undefined && { "content-length": String(Buffer.byteLength(opts.body)) }) },
      }, (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), type: res.headers["content-type"], cookie: String(res.headers["set-cookie"] ?? ""), failed: false }));
        res.on("error", fail);
        res.on("aborted", fail);
      });
      req.on("error", fail);
      if (opts.abortWhen) void opts.abortWhen().then(() => req.destroy());
      req.end(opts.body);
    });
  }

  /** Polls (event-loop turns, no fixed sleep) until every recorded event has an outcome, or `ms` pass; `full` keeps polling the whole window to catch a late extra outcome. */
  private async untilCounted(ms: number, full = false) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && (full || this.counted.length < this.recorded.length)) await new Promise((r) => setImmediate(r));
  }

  private async settle(count: number) {
    const deadline = Date.now() + 1500;
    while (this.recorded.length < count && Date.now() < deadline) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  }

  private build(s: Sent, planted: string): { method: string; path: string; body?: string } {
    const [method, template] = ROUTES[s.routeKey];
    let path = template.replace("{id}", s.uuid);
    let body = SAFE.has(method) ? undefined : JSON.stringify({ planted, role: "member", email: "x@acme.test" });
    if (s.routeKey === "siemPut") body = JSON.stringify({ url: "https://siem.example/in", hmacSecret: `${planted}-0123456789`, bearerToken: planted, enabled: true });
    if (s.routeKey === "retPut") body = JSON.stringify({ days: 90 });
    if (s.routeKey === "login") body = JSON.stringify({ email: `${s.who in USERS ? s.who : "a1"}@x.test`, password: s.password ?? "pw" });
    if (s.routeKey === "join") body = JSON.stringify({ token: "link-token", email: `${s.who in USERS ? s.who : "m1"}@x.test`, password: s.password ?? "pw" });
    if (s.routeKey === "register") body = JSON.stringify({ companyKey: "acme", companyName: "Acme", adminEmail: `${s.who in USERS ? s.who : "a1"}@x.test`, adminPassword: s.password ?? "pw" });
    if (s.routeKey === "accept") body = JSON.stringify({ token: `${s.who in USERS ? s.who : "m1"}:link`, password: s.password ?? "pw" });
    const hasBody = s.routeKey === "siemPut" || s.routeKey === "retPut" || s.routeKey === "login" || s.routeKey === "join" || s.routeKey === "register" || s.routeKey === "accept";
    if (s.variant === "badJson" && hasBody) body = `{"planted":"${planted}",`;
    if (s.variant === "bigBody" && hasBody) body = JSON.stringify({ planted, pad: "x".repeat(70_000) });
    if (s.variant === "badInput") {
      if (s.routeKey === "siemPut") body = JSON.stringify({ url: "http://siem.example/in", hmacSecret: "short", enabled: true, planted });
      else if (s.routeKey === "retPut") body = JSON.stringify({ days: 3 });
      else if (s.routeKey === "events") path += "?limit=0";
      // The export never parses `limit`, so its bad input is a bad date.
      else if (s.routeKey === "export") path += "?from=nope";
    }
    if (s.variant === "longQuery") path += `?${"a=b&".repeat(1500)}`;
    if (s.variant === "nonAscii") path = path.includes("api-keys") ? `${A}/api-keys/caf\u00e9-\u20ac` : `${path}/\u00e9\u20ac`;
    if (s.variant === "dotSegments") path = path.replace(`${A}/`, `${A}/x/../`);
    return { method, path: encodeURI(path), ...(body !== undefined && { body }) };
  }

  /** The bucket in integer milliseconds of refill: the model the limiter must agree with. True when a token was available (and is taken). */
  private drawFor(tenant: string): boolean {
    const last = this.touched[tenant] ?? this.clock;
    const credit = Math.min(BUCKET_MAX, (this.bucket[tenant] ?? BUCKET_MAX) + (this.clock - last));
    this.touched[tenant] = this.clock;
    if (credit < TOKEN_MS) { this.bucket[tenant] = credit; return false; }
    this.bucket[tenant] = credit - TOKEN_MS;
    return true;
  }

  /** The statuses an admin may see from a routed audit route once the bucket granted (or needs no) token. */
  private adminStatuses(route: RouteKey, variant: Variant): number[] {
    if ((route === "siemPut" || route === "retPut") && variant === "badJson") return [400];
    if ((route === "siemPut" || route === "retPut") && variant === "bigBody") return [413];
    if ((route === "siemPut" || route === "retPut") && variant === "badInput") return [400];
    if ((route === "events" || route === "export") && variant === "badInput") return [400];
    const mode = this.adminMode;
    if (mode === "down" || mode === "throw" || mode === "reject" || mode === "hang") return [503];
    // A garbled reply is `{ ok: true }` with nothing in it: only the two routes whose reply carries nothing are well formed, every other is a clean 503 (never a 500, never an export 200).
    if (mode === "foreignTenantEvents" && (route === "events" || route === "export")) return [503];
    if (mode === "garbled") return route === "siemDel" ? [204] : route === "siemTest" ? [200] : [503];
    if (mode === "refuses") return route === "events" || route === "export" || route === "siemPut" || route === "retPut" ? [400] : route === "siemDel" ? [404] : route === "siemTest" ? [200] : [503];
    if (route === "siemDel") return [204];
    return [200];
  }

  /** What the model expects of one request: the checks on its answer, and the one event it must have caused (if any). Draws from the bucket model where the handlers draw. */
  private judge(s: Sent, got: Got, built: { method: string; path: string }, label: string): Expect | undefined {
    const [method, template, kind] = ROUTES[s.routeKey];
    const pathname = new URL(built.path, "https://internal").pathname;
    const status = got.failed ? undefined : got.status;
    const bad = (m: string) => this.violations.push(`${label}: ${m}`);
    const routed = s.routeKey === "head" || s.routeKey === "options" || kind === "none" ? false : s.routeKey === "revoke" ? /^\/api\/accounts\/api-keys\/[^/]+$/.test(pathname) : pathname === template;
    if (!routed) {
      if (status !== undefined && status !== 404 && !(s.routeKey === "options" || s.routeKey === "head")) bad(`unrouted request answered ${status}`);
      return undefined;
    }
    if (s.routeKey === "login") {
      const u = (s.who in USERS ? s.who : "a1") as User;
      const plain = s.variant === "plain" || s.variant === "longQuery" || s.variant === "dotSegments" || s.variant === "badInput";
      if (plain && s.password === "wrong" && status !== undefined && status !== 401) bad(`wrong password answered ${status}`);
      if (plain && s.password !== "wrong" && status !== undefined && status !== 200) bad(`login answered ${status}`);
      return status === 200 ? { tenantId: USERS[u].tenantId, userId: uid(u), role: USERS[u].role, explicit: "auth.login", got, path: pathname, method } : undefined;
    }
    // A join signs the new member in: the handler's own auth.login (201, role member) is the one event, whoever (if anyone) holds a session.
    if (s.routeKey === "join") {
      const u = (s.who in USERS ? s.who : "m1") as User;
      const plain = s.variant === "plain" || s.variant === "longQuery" || s.variant === "dotSegments" || s.variant === "badInput";
      if (plain && s.password === "wrong" && status !== undefined && status !== 410) bad(`a refused join answered ${status}`);
      if (plain && s.password !== "wrong" && status !== undefined && status !== 201) bad(`join answered ${status}`);
      return status === 201 ? { tenantId: USERS[u].tenantId, userId: uid(u), role: "member", explicit: "auth.login", got, path: pathname, method } : undefined;
    }
    // Registration signs the new admin in (201, role admin) and accepting an invitation signs the member in (200, their role): each is the one auth.login, whoever (if anyone) holds a session. A refused attempt records nothing.
    if (s.routeKey === "register" || s.routeKey === "accept") {
      const reg = s.routeKey === "register";
      const u = (s.who in USERS ? s.who : reg ? "a1" : "m1") as User;
      const plain = s.variant === "plain" || s.variant === "longQuery" || s.variant === "dotSegments" || s.variant === "badInput";
      const [okStatus, refusedStatus] = reg ? [201, 409] : [200, 401];
      if (plain && s.password === "wrong" && status !== undefined && status !== refusedStatus) bad(`a refused ${s.routeKey} answered ${status}`);
      if (plain && s.password !== "wrong" && status !== undefined && status !== okStatus) bad(`${s.routeKey} answered ${status}`);
      return status === okStatus ? { tenantId: USERS[u].tenantId, userId: uid(u), role: reg ? "admin" : USERS[u].role, explicit: "auth.login", got, path: pathname, method } : undefined;
    }
    const user = s.live ? (s.who as User) : undefined;
    if (user === undefined) {
      if (status !== undefined && status !== 401) bad(`no session answered ${status}`);
      return undefined;
    }
    const u = USERS[user];
    const base: Expect = { tenantId: u.tenantId, userId: uid(user), role: u.role, got, path: pathname, method };
    const audit = kind === "draws" || kind === "read" || kind === "export";
    if (s.routeKey === "logout") return status === 204 ? { ...base, explicit: "auth.logout" } : (bad(`logout answered ${status}`), base);
    if (s.routeKey === "revoke") {
      if (status !== undefined && status !== (u.role === "admin" ? 204 : 403)) bad(`revoke answered ${status}`);
      return base;
    }
    if (!audit) return SAFE.has(method) ? undefined : base;
    if (u.role !== "admin") {
      if (status !== undefined && status !== 403) bad(`a member got ${status} from an audit route`);
      return kind === "draws" ? base : undefined;
    }
    // The token is drawn after validation, just before the port call: a body that is not JSON, too big or invalid, and an export with a bad query, draw nothing.
    const refusedInput = (s.routeKey === "siemPut" || s.routeKey === "retPut" || kind === "export") && (s.variant === "badJson" || s.variant === "bigBody" || s.variant === "badInput");
    const draws = (kind === "draws" || kind === "export") && !refusedInput;
    this.expectedDraw = draws ? 1 : 0;
    const granted = draws ? this.drawFor(u.tenantId) : true;
    if (status !== undefined) {
      if (!granted) { if (status !== 429) bad(`bucket model has no token but status ${status}`); }
      else if (!this.adminStatuses(s.routeKey, s.variant).includes(status)) bad(`status ${status}, expected ${this.adminStatuses(s.routeKey, s.variant).join("|")}`);
    }
    if (kind === "export") return status === 200 ? { ...base, explicit: "audit.export" } : undefined;
    return kind === "draws" ? base : undefined;
  }

  private checkEvent(label: string, e: AuditEvent, x: Expect) {
    if (e.tenantId !== x.tenantId) this.violations.push(`${label}: tenant ${e.tenantId}, session is ${x.tenantId}`);
    if (e.actor.userId !== x.userId || e.actor.role !== x.role) this.violations.push(`${label}: actor ${JSON.stringify(e.actor)}`);
    const want = x.explicit ?? normaliseAuditAction(x.method, x.path).action;
    if (e.action !== want) this.violations.push(`${label}: action ${e.action}, expected ${want}`);
    if (!x.got.failed && (e.status !== x.got.status || e.outcome !== eventOutcome(x.got.status))) this.violations.push(`${label}: status/outcome ${e.status}/${e.outcome}, client saw ${x.got.status}`);
    if (x.got.failed && e.status !== 0 && e.status !== 413) this.violations.push(`${label}: the client got nothing but the event says ${e.status}`);
    for (const k of Object.keys(e)) if (!EVENT_KEYS.has(k)) this.violations.push(`${label}: key ${k} in an event`);
    if (!EXPLICIT.has(e.action) && !/^[A-Z]+ \/[A-Za-z/:-]*$/.test(e.action)) this.violations.push(`${label}: action ${JSON.stringify(e.action)} is outside the closed set`);
  }

  // ---- actions ------------------------------------------------------------------------------------------------------

  private live(who: Who) { return who in USERS && this.sessions.has(this.tokenOf(who) ?? ""); }
  private pendingSlots() { return this.gateOpen; }
  touched: Record<string, number> = {};
  attempts = 0;
  expectedDraw = 0;

  actions() {
    const setup = action("plugin", { sink: Gen.choice([...ACCESS_STORE]), admin: Gen.choice([...ADMIN_MODES]) }, ({ sink, admin }) => { this.sinkMode = sink; this.adminMode = admin; });

    const mkCall = (name: string, whos: Who[], list: Array<[RouteKey, Variant]>) => action(name, { who: Gen.choice(whos), scenario: Gen.choice(list), uuid: Gen.choice(UUIDS), badPassword: Gen.bool() }, async ({ who, scenario, uuid, badPassword }) => {
      const [route, variant] = scenario;
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const s: Sent = { who, routeKey: route, variant, uuid, live: this.live(who), ...(badPassword && { password: "wrong" }) };
      const built = this.build(s, planted);
      const label = `${who} ${built.method} ${built.path.slice(0, 80)} [${variant}] sink=${this.sinkMode} admin=${this.adminMode}`;
      const before = this.recorded.length;
      const pendingBefore = this.pendingSlots();
      const attemptsBefore = this.attempts;
      this.expectedDraw = 0;
      const got = await this.http(this.base, built.method, built.path, who, planted, { ...(built.body !== undefined && { body: built.body }), csrf: route === "login" || route === "join" || route === "register" || route === "accept" });
      this.responses.push(got.body);
      if (got.failed && variant !== "bigBody") this.violations.push(`${label}: no answer`);
      const x = this.judge(s, got, built, label);
      if (this.attempts - attemptsBefore !== this.expectedDraw) this.violations.push(`${label}: ${this.attempts - attemptsBefore} bucket draws, the model says ${this.expectedDraw}`);
      const expected = x === undefined ? 0 : 1;
      await this.settle(before + expected);
      const added = this.recorded.slice(before);
      if (added.length !== expected) { this.violations.push(`${label}: ${added.length} events, expected ${expected} (${added.map((e) => e.action).join(",")})`); return; }
      if (x && added[0]) this.checkEvent(label, added[0], x);
      // Answered while the sink call is still pending: the plugin never holds the response.
      if (this.sinkMode === "gate" && expected === 1 && this.pendingSlots() < Math.min(CAP, pendingBefore + 1)) this.violations.push(`${label}: the gated sink call is not pending although the request was answered`);
    });

    // The same GET with and without the facet answers identically, whatever the plugin does (the free activity log must not change).
    const pin = action("pin", { who: Gen.choice(WHO), route: Gen.choice(["activity", "session", "head", "options", "unknownPost"] as RouteKey[]), uuid: Gen.choice(UUIDS) }, async ({ who, route, uuid }) => {
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const built = this.build({ who, routeKey: route, variant: "plain", uuid, live: this.live(who) }, planted);
      const a = await this.http(this.base, built.method, built.path, who, planted, built.body === undefined ? {} : { body: built.body });
      const b = await this.http(this.control, built.method, built.path, who, planted, built.body === undefined ? {} : { body: built.body });
      if (JSON.stringify([a.status, a.body, a.type, a.cookie]) !== JSON.stringify([b.status, b.body, b.type, b.cookie])) this.violations.push(`pin ${who} ${built.method} ${built.path}: differs with the facet: ${a.status} ${a.body.slice(0, 60)} vs ${b.status} ${b.body.slice(0, 60)}`);
    });

    // Several tenants at once: the events keep their own tenant and actor.
    const concurrent = action("concurrent", { users: Gen.int(2, 6), mix: Gen.int(0, 999) }, async ({ users, mix }) => {
      const picks = Array.from({ length: users }, (_, i) => ({ who: USER_IDS[(mix + i) % USER_IDS.length]!, route: (["revoke", "status", "events", "session", "revoke"] as RouteKey[])[(mix + i * 3) % 5]! }));
      const before = this.recorded.length;
      const gots = await Promise.all(picks.map(async (p) => {
        const planted = `PLANTED-SECRET-${++this.n}`;
        this.planted.push(planted);
        const s: Sent = { who: p.who, routeKey: p.route, variant: "plain", uuid: UUIDS[0]!, live: this.live(p.who) };
        const built = this.build(s, planted);
        return { s, built, got: await this.http(this.base, built.method, built.path, p.who, planted, built.body === undefined ? {} : { body: built.body }) };
      }));
      const expects: Expect[] = [];
      gots.forEach((g, i) => { const x = this.judge(g.s, g.got, g.built, `concurrent[${i}]`); if (x) expects.push(x); });
      await this.settle(before + expects.length);
      const added = this.recorded.slice(before);
      const key = (t: string, u: string, a: string, st: number) => `${t}|${u}|${a}|${st}`;
      const want = expects.map((x) => key(x.tenantId, x.userId, x.explicit ?? normaliseAuditAction(x.method, x.path).action, x.got.status)).sort();
      const have = added.map((e) => key(e.tenantId, e.actor.userId, e.action, e.status)).sort();
      if (JSON.stringify(want) !== JSON.stringify(have)) this.violations.push(`concurrent: events ${JSON.stringify(have)} differ from ${JSON.stringify(want)}`);
    });

    // A burst into a hung sink: every request is answered, the sink gets exactly the free slots, the rest is counted dropped.
    const burst = action("burst", { count: Gen.int(30, 45), tenant: Gen.choice(["a1", "a2", "a3"] as User[]) }, async ({ count, tenant }) => {
      this.sinkMode = "gate";
      const before = this.recorded.length;
      const callsBefore = this.received.length;
      const droppedBefore = this.counted.filter((o) => o === "dropped").length;
      const pending = this.pendingSlots();
      const gots = await Promise.all(Array.from({ length: count }, () => {
        const planted = `PLANTED-SECRET-${++this.n}`;
        this.planted.push(planted);
        return this.http(this.base, "DELETE", `${A}/api-keys/${UUIDS[0]}`, tenant, planted);
      }));
      if (gots.some((g) => g.failed)) this.violations.push("burst: a request got no answer while the sink hung");
      await this.settle(before + count);
      const free = Math.max(0, CAP - pending);
      const delivered = this.received.length - callsBefore;
      const dropped = this.counted.filter((o) => o === "dropped").length - droppedBefore;
      if (this.recorded.length - before !== count) this.violations.push(`burst of ${count} emitted ${this.recorded.length - before} events`);
      if (delivered !== Math.min(count, free) || dropped !== count - delivered) this.violations.push(`burst of ${count} with ${pending} pending: ${delivered} delivered, ${dropped} dropped, expected ${Math.min(count, free)} delivered`);
    });

    // The client goes away after the session resolved and before any answer: one event, status 0.
    const liveUsers = () => USER_IDS.filter((u) => this.live(u));
    const abort = action("abort", { who: Gen.choice(liveUsers) }, async ({ who }) => {
      let entered!: () => void;
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      const enteredP = new Promise<void>((r) => { entered = r; });
      this.revokeGate = { entered, wait, release };
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const before = this.recorded.length;
      const got = await this.http(this.base, "DELETE", `${A}/api-keys/${UUIDS[0]}`, who, planted, { abortWhen: () => enteredP });
      await this.settle(before + 1);
      this.revokeGate = undefined;
      release();
      await this.settle(before + 1);
      const added = this.recorded.slice(before);
      if (!got.failed) this.violations.push("abort: the client was not cut off");
      if (added.length !== 1 || added[0]?.status !== 0 || added[0]?.outcome !== "failed" || added[0]?.tenantId !== USERS[who].tenantId || added[0]?.actor.userId !== uid(who)) this.violations.push(`abort ${who}: ${JSON.stringify(added.map((e) => [e.status, e.outcome, e.tenantId, e.actor.userId]))}`);
    }).when(() => liveUsers().length > 0);

    // The client goes away before the session resolved, and the handler runs on: still exactly one event, status 0, with the actor of that session.
    const disconnectBeforeSession = action("disconnectBeforeSession", { who: Gen.choice(liveUsers), route: Gen.choice(["DELETE", "POST"] as const) }, async ({ who, route }) => {
      let entered!: () => void;
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      const enteredP = new Promise<void>((r) => { entered = r; });
      this.sessionGate = { entered, wait };
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const before = this.recorded.length;
      const path = route === "DELETE" ? `${A}/api-keys/${UUIDS[0]}` : `${A}/logout`;
      const got = await this.http(this.base, route, path, who, planted, { abortWhen: () => enteredP, ...(route === "POST" && { body: "{}" }) });
      // Let the server notice the departure before the session is allowed to resolve.
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      this.sessionGate = undefined;
      release();
      await this.settle(before + 1);
      const added = this.recorded.slice(before);
      if (!got.failed) this.violations.push("disconnectBeforeSession: the client was not cut off");
      if (added.length !== 1 || added[0]?.status !== 0 || added[0]?.outcome !== "failed" || added[0]?.tenantId !== USERS[who].tenantId || added[0]?.actor.userId !== uid(who)) this.violations.push(`disconnectBeforeSession ${route} ${who}: ${JSON.stringify(added.map((e) => [e.action, e.status, e.outcome, e.tenantId, e.actor.userId]))}`);
      if (route === "POST") this.mint(who);
    }).when(() => liveUsers().length > 0);

    const liveAdmins = () => (["a1", "a2", "a3"] as User[]).filter((u) => this.live(u));

    // A hold on one handler step: the client leaves while the handler waits there, then the handler is let go.
    const holdAndLeave = async (slot: "logout" | "login" | "list", send: (abortWhen: () => Promise<void>) => Promise<Got>) => {
      let entered!: () => void;
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      const enteredP = new Promise<void>((r) => { entered = r; });
      this.holds[slot] = { entered, wait };
      const got = await send(() => enteredP);
      // Let the server notice the departure before the handler is allowed on.
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      delete this.holds[slot];
      release();
      return got;
    };
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 1500;
      while (!done() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    };

    // The client leaves while the export's session is being looked up: the handler must finish (counted aborted), draw no token and call no plugin.
    const disconnectDuringSessionLookup = action("disconnectDuringSessionLookup", { who: Gen.choice(liveAdmins) }, async ({ who }) => {
      let entered!: () => void;
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      const enteredP = new Promise<void>((r) => { entered = r; });
      this.sessionGate = { entered, wait };
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const before = this.recorded.length;
      const [draws, lists, outcomes] = [this.attempts, this.listCalls, this.exportOutcomes.length];
      const got = await this.http(this.base, "GET", `${P}/events/export.ndjson`, who, planted, { abortWhen: () => enteredP });
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      this.sessionGate = undefined;
      release();
      await until(() => this.exportOutcomes.length > outcomes);
      if (!got.failed) this.violations.push("disconnectDuringSessionLookup: the client was not cut off");
      if (JSON.stringify(this.exportOutcomes.slice(outcomes)) !== '["aborted"]') this.violations.push(`disconnectDuringSessionLookup ${who}: export outcomes ${JSON.stringify(this.exportOutcomes.slice(outcomes))}, the handler did not finish as aborted`);
      if (this.attempts !== draws) this.violations.push(`disconnectDuringSessionLookup ${who}: ${this.attempts - draws} bucket draws, expected none`);
      if (this.listCalls !== lists) this.violations.push(`disconnectDuringSessionLookup ${who}: the plugin was called ${this.listCalls - lists} times, expected none`);
      if (this.recorded.length !== before) this.violations.push(`disconnectDuringSessionLookup ${who}: ${this.recorded.length - before} events, expected none`);
    }).when(() => liveAdmins().length > 0);

    // The client leaves after the session resolved and before the handler answered: exactly one event for the request, whichever route and whatever it still does.
    //  - logout: the edge event (status 0, the route's own action); the explicit auth.logout the handler reaches afterwards is dropped;
    //  - login: no session exists at the edge, so the handler's own auth.login (status 200, what it did) is the one;
    //  - export: nothing was handed over before the client left, so no event at all (the first byte is what makes it an export).
    const disconnectBeforeAnswer = action("disconnectBeforeAnswer", { who: Gen.choice(liveAdmins), route: Gen.choice(["logout", "login", "export"] as const) }, async ({ who, route }) => {
      this.adminMode = "ok";
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const before = this.recorded.length;
      const [draws, outcomes] = [this.attempts, this.exportOutcomes.length];
      const token = this.tokenOf(who);
      const wantEvents = route === "export" ? 0 : 1;
      // The export draws its token as the limiter does; with the bucket empty the handler answers 429 at once and never waits on the plugin.
      if (route === "export" && !this.drawFor(USERS[who].tenantId)) {
        const refused = await this.http(this.base, "GET", `${P}/events/export.ndjson`, who, planted);
        if (refused.status !== 429 || this.recorded.length !== before) this.violations.push(`disconnectBeforeAnswer export ${who}: bucket empty but status ${refused.status}, ${this.recorded.length - before} events`);
        return;
      }
      const got = route === "login"
        ? await holdAndLeave("login", (abortWhen) => this.http(this.base, "POST", `${A}/login`, "none", planted, { abortWhen, csrf: true, body: JSON.stringify({ email: `${who}@x.test`, password: "pw" }) }))
        : route === "logout"
          ? await holdAndLeave("logout", (abortWhen) => this.http(this.base, "POST", `${A}/logout`, who, planted, { abortWhen, body: "{}" }))
          : await holdAndLeave("list", (abortWhen) => this.http(this.base, "GET", `${P}/events/export.ndjson`, who, planted, { abortWhen }));
      if (route === "export") await until(() => this.exportOutcomes.length > outcomes);
      else await this.settle(before + wantEvents);
      const added = this.recorded.slice(before);
      const label = `disconnectBeforeAnswer ${route} ${who}`;
      if (!got.failed) this.violations.push(`${label}: the client was not cut off ${got.status} ${got.body.slice(0, 80)}`);
      if (added.length !== wantEvents) { this.violations.push(`${label}: ${added.length} events, expected ${wantEvents} (${added.map((e) => e.action).join(",")})`); }
      else if (route === "logout" && added[0] && (added[0].action !== "POST /api/accounts/logout" || added[0].status !== 0 || added[0].outcome !== "failed")) this.violations.push(`${label}: ${JSON.stringify([added[0].action, added[0].status, added[0].outcome])}`);
      else if (route === "login" && added[0] && (added[0].action !== "auth.login" || added[0].status !== 200)) this.violations.push(`${label}: ${JSON.stringify([added[0].action, added[0].status])}`);
      if (added[0] && (added[0].tenantId !== USERS[who].tenantId || added[0].actor.userId !== uid(who))) this.violations.push(`${label}: event for ${added[0].tenantId}/${added[0].actor.userId}`);
      if (route === "export") {
        if (JSON.stringify(this.exportOutcomes.slice(outcomes)) !== '["aborted"]') this.violations.push(`${label}: export outcomes ${JSON.stringify(this.exportOutcomes.slice(outcomes))}`);
        if (this.attempts - draws !== 1) this.violations.push(`${label}: ${this.attempts - draws} bucket draws, expected 1`);
      }
      // The logout ran on in the handler: the session is gone. The next use of this user needs a fresh one.
      if (route === "logout" && token !== undefined && this.sessions.has(token)) this.violations.push(`${label}: the session survived the logout`);
      if (route === "logout") this.mint(who);
    }).when(() => liveAdmins().length > 0);

    // A logout while another request of the same session is in flight: both are recorded, each once, with the actor of that session.
    const logoutRace = action("logoutRace", { who: Gen.choice(liveUsers) }, async ({ who }) => {
      let entered!: () => void;
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      const enteredP = new Promise<void>((r) => { entered = r; });
      this.revokeGate = { entered, wait, release };
      const pa = `PLANTED-SECRET-${++this.n}`;
      const pb = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(pa, pb);
      const before = this.recorded.length;
      const token = this.tokenOf(who) ?? "";
      const inflight = this.http(this.base, "DELETE", `${A}/api-keys/${UUIDS[1]}`, who, pa);
      await enteredP;
      const out = await this.http(this.base, "POST", `${A}/logout`, who, pb, { body: "{}" });
      const stillValid = this.sessions.has(token);
      release();
      const done = await inflight;
      this.revokeGate = undefined;
      await this.settle(before + 2);
      const added = this.recorded.slice(before);
      const actions = added.map((e) => e.action).sort();
      const wantA = normaliseAuditAction("DELETE", `${A}/api-keys/${UUIDS[1]}`).action;
      if (out.status !== 204 || stillValid) this.violations.push(`logoutRace ${who}: logout answered ${out.status}, session still valid ${stillValid}`);
      if (JSON.stringify(actions) !== JSON.stringify([wantA, "auth.logout"].sort())) this.violations.push(`logoutRace ${who}: events ${JSON.stringify(actions)}`);
      for (const e of added) if (e.tenantId !== USERS[who].tenantId || e.actor.userId !== uid(who)) this.violations.push(`logoutRace ${who}: event for ${e.tenantId}/${e.actor.userId}`);
      const generic = added.find((e) => e.action === wantA);
      if (generic && generic.status !== done.status) this.violations.push(`logoutRace ${who}: in-flight request saw ${done.status}, event says ${generic.status}`);
      this.mint(who);
    }).when(() => liveUsers().length > 0);

    // An admin starts an export and leaves after the first chunk: still exactly one audit.export.
    const leaveExport = action("leaveExport", { who: Gen.choice(liveAdmins), size: Gen.choice([1, 1500, 3000]) }, async ({ who, size }) => {
      this.adminMode = "ok";
      const t = USERS[who].tenantId;
      const list = (this.store[t] ??= []);
      while (list.length < size) list.push({ schemaVersion: 1, eventId: `5eed0000-0000-4000-8000-${String(list.length).padStart(12, "0")}`, occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01.000Z", tenantId: t, actor: { userId: uid("a1"), role: "admin" }, action: "POST /seed", outcome: "success", status: 200, targetIds: [] });
      const planted = `PLANTED-SECRET-${++this.n}`;
      this.planted.push(planted);
      const before = this.recorded.length;
      const granted = this.drawFor(t);
      const token = this.tokenOf(who) ?? "";
      const got = await new Promise<number>((resolve) => {
        const req = request(`${this.base}${P}/events/export.ndjson`, { method: "GET", agent: false, headers: { cookie: `knowhow_session=${token}`, connection: "close" } }, (res) => {
          res.once("data", () => res.destroy());
          res.on("error", () => resolve(res.statusCode ?? 0));
          res.on("close", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", () => resolve(0));
        req.end();
      });
      await this.settle(before + (granted ? 1 : 0));
      const exports = this.recorded.slice(before).filter((e) => e.action === "audit.export");
      if (granted && (got !== 200 || exports.length !== 1)) this.violations.push(`leaveExport ${who}: status ${got}, ${exports.length} audit.export events`);
      if (!granted && (got !== 429 || exports.length !== 0)) this.violations.push(`leaveExport ${who}: bucket empty but status ${got} and ${exports.length} events`);
  }).when(() => liveAdmins().length > 0);

    const advance = action("advance", { ms: Gen.choice([0, 1, 999, 60_000, TOKEN_MS - 1, TOKEN_MS, TOKEN_MS + 1, 10 * TOKEN_MS, 25 * TOKEN_MS]) }, ({ ms }) => { this.clock += ms; });
    // The budgets are measured by the host's own real timers inside a real HTTP server, so a fake clock cannot drive them: poll (bounded) until every event has its one outcome.
    const wait = action("wait", {}, async () => { await this.untilCounted(BUDGET + 25); });
    const settleSome = action("settleSink", { how: Gen.choice(["ok", "reject"] as const), count: Gen.int(1, 40) }, async ({ how, count }) => {
      for (const release of this.gates.splice(0, count)) release(how);
      for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    });
    return [setup, mkCall("audit call", WHO_AUDIT, AUDIT_SCENARIOS), mkCall("audit call again", WHO_AUDIT, AUDIT_SCENARIOS), mkCall("audit call once more", WHO_AUDIT, AUDIT_SCENARIOS), mkCall("app call", WHO, APP_SCENARIOS), mkCall("app call again", WHO, APP_SCENARIOS), pin, concurrent, burst, abort, disconnectBeforeSession, disconnectDuringSessionLookup, disconnectBeforeAnswer, logoutRace, leaveExport, advance, wait, settleSome];
  }

  async check(c: C) {
    // Quiesce: settle every pending sink call, wait for the budgets, then every event must have been counted once.
    this.sinkMode = "store"; this.adminMode = "ok";
    for (const release of this.gates.splice(0)) release("ok");
    await this.untilCounted(2500);
    // A budget timer that fired late would add a second outcome: keep polling for one more budget (bounded, real timers under test) and count again.
    await this.untilCounted(BUDGET + 20, true);

    const ids = this.recorded.map((e) => e.eventId);
    if (new Set(ids).size !== ids.length) this.violations.push("a duplicate eventId was emitted");
    const tally: Record<string, number> = {};
    for (const o of this.counted) tally[o] = (tally[o] ?? 0) + 1;
    for (const o of Object.keys(tally)) if (!["sent", "failed", "timeout", "dropped"].includes(o)) this.violations.push(`outcome ${o}`);
    // Every export ends in one outcome from the closed set, with one duration of the same outcome.
    for (const o of this.exportOutcomes) if (!["ok", "truncated_events", "truncated_time", "aborted", "failed_first_page", "failed_midstream", "rejected", "rate_limited"].includes(o)) this.violations.push(`export outcome ${o}`);
    // The duration histogram measures streams only: one sample for every export that ended after the 200 went out (ok, truncated, failed midstream), none for a refusal (rejected, rate_limited, failed_first_page), and at most one for an abort (before or after the headers).
    const streamed = ["ok", "truncated_events", "truncated_time", "failed_midstream"];
    const count = (xs: string[], o: string) => xs.filter((x) => x === o).length;
    for (const o of ["rejected", "rate_limited", "failed_first_page"]) if (count(this.exportDurations, o) !== 0) this.violations.push(`a ${o} export recorded a duration`);
    for (const o of streamed) if (count(this.exportDurations, o) !== count(this.exportOutcomes, o)) this.violations.push(`export outcome ${o}: ${count(this.exportOutcomes, o)} counted but ${count(this.exportDurations, o)} durations`);
    if (count(this.exportDurations, "aborted") > count(this.exportOutcomes, "aborted")) this.violations.push("more aborted durations than aborted exports");
    if (this.counted.length !== this.recorded.length) this.violations.push(`${this.recorded.length} events emitted, ${this.counted.length} counted (${JSON.stringify(tally)})`);
    const delivered = this.received.flatMap((r) => r.events.map((e) => e.eventId));
    if (new Set(delivered).size !== delivered.length) this.violations.push("an event reached the plugin twice");
    if (delivered.length !== this.recorded.length - (tally.dropped ?? 0)) this.violations.push(`${delivered.length} delivered, ${this.recorded.length} emitted, ${tally.dropped ?? 0} dropped`);
    for (const r of this.received) if (r.events.length !== 1 || r.events[0]?.tenantId !== r.tenantId || !TENANTS.includes(r.tenantId)) this.violations.push(`plugin got ${JSON.stringify([r.tenantId, r.events.length])}`);
    if (this.maxInFlight > CAP) this.violations.push(`${this.maxInFlight} sink calls in flight`);
    const text = JSON.stringify([this.recorded, this.received]) + this.responses.join("\n");
    for (const p of this.planted) if (text.includes(p)) this.violations.push(`planted value ${p} reached an event or a response`);
    for (const t of this.sessions.keys()) if (text.includes(t)) this.violations.push("a session token reached an event or a response");
    if (/sess-|PLANTED-plugin|PLANTED-admin|PLANTED-late/.test(text)) this.violations.push("a session id or a plugin error text reached an event or a response");

    // What each tenant lists is exactly what the plugin stored for it, and no other tenant's.
    this.clock += 100 * TOKEN_MS;
    for (const u of ["a1", "a2", "a3"] as User[]) this.mint(u);
    for (const u of ["a1", "a2", "a3"] as User[]) {
      const tenant = USERS[u].tenantId;
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const got = await this.http(this.base, "GET", `${P}/events?limit=1000${cursor ? `&cursor=${cursor}` : ""}`, u, "PLANTED-LIST");
        if (got.status !== 200) { this.violations.push(`final list ${u}: ${got.status}`); break; }
        const page = JSON.parse(got.body) as { events: Array<{ eventId: string; tenantId: string }>; nextCursor?: string };
        for (const e of page.events) { seen.push(e.eventId); if (e.tenantId !== tenant) this.violations.push(`final list ${u}: saw an event of ${e.tenantId}`); }
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      const stored = (this.store[tenant] ?? []).map((e) => e.eventId);
      if (JSON.stringify(seen) !== JSON.stringify(stored)) this.violations.push(`final list ${u}: ${seen.length} events listed, ${stored.length} stored`);
      const exported = await this.http(this.base, "GET", `${P}/events/export.ndjson`, u, "PLANTED-EXPORT");
      const lines = exported.body.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { eventId?: string; tenantId?: string });
      // The export records itself after its first page, so a later page may carry that very event: the lines are a prefix of what is stored by now.
      const storedNow = (this.store[tenant] ?? []).map((e) => e.eventId);
      if (exported.status !== 200 || lines.length < stored.length || JSON.stringify(lines.map((l) => l.eventId)) !== JSON.stringify(storedNow.slice(0, lines.length)) || lines.some((l) => l.tenantId !== tenant)) this.violations.push(`final export ${u}: status ${exported.status}, ${lines.length} lines, ${stored.length} stored`);
      // Whatever the plugin keeps for a tenant was handed over for that tenant, under its own tenant id.
      const handed = new Set(this.received.filter((r) => r.tenantId === tenant).flatMap((r) => r.events.map((e) => e.eventId)));
      for (const id of stored) if (!id.startsWith("5eed0000-") && !handed.has(id)) this.violations.push(`final ${u}: ${id} is stored but was never handed over for ${tenant}`);
    }
    c.verify(this.violations.length === 0, this.violations.slice(0, 6).join("; "));
  }
}

lawTest(() => new AuditHostSeamLaw());
