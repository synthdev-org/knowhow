// lexlegis law (high level): the host's audit management routes (/api/accounts/audit/*) over a model plugin store (docs/tenant-guides/audit-export.md).
// The REAL accounts HTTP server runs on a loopback socket with the REAL guardAuditAdmin (40 ms budget) around a model AuditAdminPort that keeps events per
// tenant, with cursor paging, and may be down, throwing, hanging, or failing after its first page. Sessions: admin and member of tenant A, admin of tenant B, a bad token, none.
// The model events carry an extra field no DTO may carry; an event with any field outside the seam's bounds (hostile text in an id, a timestamp, the actor, an IP or a detail value) is a clean 503.
// Properties:
//  - the tenant the plugin sees is always the session's tenant, never a `tenantId` in the query, a header or a body;
//  - a member (403) and an unauthenticated caller (401) reach the plugin with nothing, and a refused member does not draw from the admin's rate bucket;
//  - the export streams every event of the session's tenant exactly once, in order, one JSON object per line (no event of another tenant, no extra field),
//    and records exactly one `audit.export` event when it answers 200 and none when it answers anything else;
//  - a plugin that is down, throws or hangs before the first page is a clean 503 `audit_unavailable` with a JSON body, never a half-written 200;
//    a plugin that fails after the first page ends the stream with an error line after the first full page;
//  - paging through `events` with any limit visits every event of the tenant exactly once;
//  - invalid input (limit out of range, malformed dates, empty cursor, from after to, strict-body extras, non-https url, short secret, bad retention days) is a 400 and the plugin is not called;
//  - the tenant has three separate rate buckets: config writes and the SIEM test (`write`), the export (`export`) and the plain reads (`read`: events, status, GET siem, GET retention); each route draws exactly one token from its own bucket and only after validation;
//    an exhausted bucket is a 429 (`rate_limited`) with no plugin call for the routes of that bucket, and affects neither the tenant's routes of the other two buckets nor the other tenant;
//  - an HMAC secret or bearer token sent to the plugin never appears in any response or in any emitted audit event;
//  - every route answers a member 403 and nobody 401 without reaching the plugin, answers an admin with the documented body (only the DTO fields), and passes
//    each refusal of the plugin through as its documented status (invalid cursor, invalid input 400, no SIEM config 404, a failed probe a 200 with its reason);
//  - a body that is not JSON, not an object, empty or over 64 KiB is a 400 or 413 with no plugin call (the bucket is drawn after validation, so these cost nothing);
//  - with no plugin installed every path under /api/accounts/audit/ answers 404 audit_unavailable before any authentication, for every caller and method, and
//    records and calls nothing; with a plugin, an unknown path, a wrong method or a path just outside the prefix is the ordinary 404 not_found;
//  - a plugin that lists an event of another tenant is a clean 503 on the list and the export, nothing of it in the response, and no audit.export recorded;
//  - from and to reach the plugin as canonical ISO instants (three fraction digits) whatever valid form the caller wrote;
//  - a status with a count that is not a whole number of at least 0, and a retention reply that is not null or a whole number from 30 to 3650, is a clean 503 audit_unavailable;
//  - an export stops at the configured event or time cap with a `truncated` line carrying the resume cursor, after a whole page, and never earlier;
//  - an export started cross-site (Sec-Fetch-Site: cross-site) is a 403 forbidden after the role check, with no plugin call, no bucket draw and no event; same-site, same-origin, none and an absent header start it;
//  - the export ignores a `limit` it would reject on the page route (limit=abc streams normally);
//  - an export the client leaves still records exactly one audit.export and leaves the server answering.
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditAdminPort, AuditEvent, StoredAuditEvent } from "@knowhow/tier1-ports";

import { createAccountsServer } from "../packages/accounts/src/adapters/http/accounts-http-server.ts";
import { buildDeps } from "../packages/accounts/src/adapters/http/http-test-support.ts";
import { guardAuditAdmin } from "../packages/accounts/src/app/audit-admin-guard.ts";

const SESSIONS = {
  adminA: { token: "tok-admin-a", s: { ok: true, userId: "uA1", tenantId: "tenant-a", role: "admin", sessionId: "sess-1" } },
  memberA: { token: "tok-member-a", s: { ok: true, userId: "uA2", tenantId: "tenant-a", role: "member", sessionId: "sess-2" } },
  adminB: { token: "tok-admin-b", s: { ok: true, userId: "uB1", tenantId: "tenant-b", role: "admin", sessionId: "sess-3" } },
} as const;
type Who = keyof typeof SESSIONS | "bad" | "none";
const WHO: Who[] = ["adminA", "memberA", "adminB", "bad", "none"];
type Mode = "ok" | "down" | "throw" | "hang" | "midFail" | "refuse" | "foreign" | "badCounts" | "badDays" | "badPage";
const MODES: Mode[] = ["ok", "ok", "down", "throw", "hang", "midFail"];
const A = "/api/accounts";
const P = `${A}/audit`;
// [method, path under /api/accounts/audit, name]
const AUDIT_ROUTES: Array<[string, string, string]> = [
  ["GET", "/events", "events"], ["GET", "/events/export.ndjson", "export"], ["GET", "/siem", "siemGet"], ["PUT", "/siem", "siemPut"], ["DELETE", "/siem", "siemDel"],
  ["POST", "/siem/test", "siemTest"], ["GET", "/retention", "retGet"], ["PUT", "/retention", "retPut"], ["GET", "/status", "status"],
];
type BucketName = "write" | "export" | "read" | "siem_delete";
const BUCKET_OF: Record<string, BucketName> = { events: "read", export: "export", siemGet: "read", siemPut: "write", siemDel: "siem_delete", siemTest: "write", retGet: "read", retPut: "write", status: "read" };
const BUCKETS: BucketName[] = ["write", "export", "read", "siem_delete"];
const SIEM_KEYS = ["createdAt", "enabled", "hasBearerToken", "hasSecret", "updatedAt", "url"];
// Every field of a stored event is held to the seam's bounds by the host, so hostile text can only arrive in a field that violates them: each is a `badPage` kind and never reaches a response.
const BAD_KINDS = ["empty", "stuck", "tooMany", "action", "outcome", "status", "eventId", "occurredAt", "recordedAt", "actorId", "actorRole", "targets", "ip", "detail"] as const;
type BadKind = (typeof BAD_KINDS)[number];
const UUID_OF = (tenant: string, i: number) => `0000000${tenant === "tenant-a" ? "a" : "b"}-0000-4000-8000-${String(i).padStart(12, "0")}`;
const HOSTILE = ["POST /x\ny", "a\u2028b\u2029c", 'q"uote', "back\\slash", "</script>", "caf\u00e9 \u202e"];

class AuditAdminRoutesLaw extends Law {
  base = "";
  close: (() => Promise<void>) | undefined;
  closers: Array<() => Promise<void>> = [];
  private modeNow: Mode = "ok";
  modesSeen = new Set<Mode>();
  badKind: BadKind = "empty";
  replies: Array<Record<string, string> | undefined> = [];
  get mode(): Mode { return this.modeNow; }
  // A hung plugin call is released when the mode moves on, so its slot in the guard's per-method cap is given back (the cap itself is the guard's own law).
  private hangReleases: Array<() => void> = [];
  set mode(m: Mode) { this.modeNow = m; this.modesSeen.add(m); if (m !== "hang") for (const r of this.hangReleases.splice(0)) r(); }
  counts: { backlog: unknown; parkedRanges: unknown } = { backlog: 0, parkedRanges: 0 };
  days: unknown = 365;
  ranges: Array<{ from?: string; to?: string }> = [];
  store: Record<string, StoredAuditEvent[]> = {};
  portCalls: Array<{ method: string; tenantId: string }> = [];
  emitted: AuditEvent[] = [];
  limiterKeys: string[] = [];
  blocked = new Set<string>();
  drawn: string[] = [];
  responses: string[] = [];
  planted: string[] = [];
  violations: string[] = [];
  n = 0;
  restore: Array<() => void> = [];
  bareBase = "";
  limits = { maxEvents: 5_000_000, maxMs: 600_000 };
  clock = 0;
  tickMs = 0;

  override runs() { return 30; }
  override maxActions() { return 12; }

  private events(tenant: string, count: number): StoredAuditEvent[] {
    return Array.from({ length: count }, (_, i) => ({
      schemaVersion: 1 as const, eventId: UUID_OF(tenant, i), occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01.000Z", tenantId: tenant,
      actor: { userId: i % 3 === 0 ? "system" : UUID_OF("tenant-b", 0), role: i % 3 === 0 ? ("system" as const) : ("admin" as const) }, action: "POST /api/accounts/x", outcome: "success" as const, status: 200, targetIds: [],
      leak: "PLANTED-EXTRA-FIELD",
    })) as StoredAuditEvent[];
  }

  private tenantOf(first: unknown) { return typeof first === "string" ? first : (first as { tenantId: string }).tenantId; }

  async given() {
    this.modesSeen = new Set(); this.replies = [];
    this.mode = "ok"; this.store = { "tenant-a": this.events("tenant-a", 2100), "tenant-b": this.events("tenant-b", 1001) }; this.portCalls = []; this.emitted = []; this.limiterKeys = []; this.drawn = []; this.blocked = new Set();
    this.responses = []; this.planted = []; this.violations = []; this.n = 0;
    this.limits = { maxEvents: 5_000_000, maxMs: 600_000 }; this.clock = 1_700_000_000_000; this.tickMs = 0; this.closers = [];
    for (const k of ["warn", "error", "info"] as const) {
      const orig = console[k];
      console[k] = () => undefined;
      this.restore.push(() => { console[k] = orig; });
    }
    const self = this;
    const unavailable = { ok: false, reason: "unavailable" };
    const gate = async (method: string, first: unknown, ok: () => unknown, refusal: unknown = unavailable) => {
      self.portCalls.push({ method, tenantId: self.tenantOf(first) });
      if (self.mode === "refuse") return refusal;
      if (self.mode === "throw") throw new Error("plugin exploded");
      if (self.mode === "hang") return await new Promise<unknown>((r) => self.hangReleases.push(() => r(unavailable)));
      if (self.mode === "down") return unavailable;
      return ok();
    };
    const siem = (s: string) => ({ url: s, enabled: true, hasSecret: true, hasBearerToken: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" });
    const port = {
      list: (input: { tenantId: string; cursor?: string; limit: number; from?: string; to?: string }) =>
        gate("list", input, () => {
          self.ranges.push({ ...(input.from !== undefined && { from: input.from }), ...(input.to !== undefined && { to: input.to }) });
          if (self.mode === "midFail" && input.cursor !== undefined) return unavailable;
          // A plugin that hands over an event of another tenant (even after a page of the right one).
          if (self.mode === "foreign") return { ok: true, events: [...(self.store[input.tenantId] ?? []).slice(0, 1), { ...self.events("tenant-other", 1)[0]!, eventId: "PLANTED-FOREIGN-EVENT" }] };
          const all = self.store[input.tenantId] ?? [];
          // A page the host must refuse: an empty page that promises more, a cursor that does not move, more events than asked, or an event outside the documented bounds.
          if (self.mode === "badPage") {
            const one = self.events(input.tenantId, 1);
            switch (self.badKind) {
              case "empty": return { ok: true, events: [], nextCursor: "c1" };
              case "stuck": return { ok: true, events: one, nextCursor: input.cursor ?? "c1" };
              case "tooMany": return { ok: true, events: self.events(input.tenantId, input.limit + 1) };
              case "action": return { ok: true, events: [{ ...one[0]!, action: "POST /x\n{\"forged\":true}" }] };
              case "outcome": return { ok: true, events: [{ ...one[0]!, outcome: "maybe" }] };
              case "status": return { ok: true, events: [{ ...one[0]!, status: 1000 }] };
              case "eventId": return { ok: true, events: [{ ...one[0]!, eventId: 'forged"\n' }] };
              case "occurredAt": return { ok: true, events: [{ ...one[0]!, occurredAt: "forged\u2028<b>" }] };
              case "recordedAt": return { ok: true, events: [{ ...one[0]!, recordedAt: "2026-13-45T99:99:99Z" }] };
              case "actorId": return { ok: true, events: [{ ...one[0]!, actor: { userId: "forged\nuser", role: "admin" } }] };
              case "actorRole": return { ok: true, events: [{ ...one[0]!, actor: { userId: "system", role: "forged" } }] };
              case "targets": return { ok: true, events: [{ ...one[0]!, targetIds: Array.from({ length: 5 }, () => UUID_OF("tenant-a", 1)) }] };
              case "ip": return { ok: true, events: [{ ...one[0]!, clientIp: "forged.example" }] };
              case "detail": return { ok: true, events: [{ ...one[0]!, detail: { k: "forged" } }] };
            }
          }
          let from = 0;
          if (input.cursor !== undefined) {
            if (!/^c\d+$/.test(input.cursor)) return { ok: false, reason: "invalid_cursor" };
            from = Number(input.cursor.slice(1));
          }
          const events = all.slice(from, from + input.limit);
          return { ok: true, events, ...(from + input.limit < all.length ? { nextCursor: `c${from + input.limit}` } : {}) };
        }, { ok: false, reason: "invalid_cursor" }),
      getSiem: (t: string) => gate("getSiem", t, () => ({ ok: true, config: siem("https://siem.example/in") })),
      putSiem: (i: { tenantId: string; url: string }) => gate("putSiem", i, () => ({ ok: true, config: siem(i.url) }), { ok: false, reason: "invalid" }),
      deleteSiem: (t: string) => gate("deleteSiem", t, () => ({ ok: true }), { ok: false, reason: "not_found" }),
      testSiem: (t: string) => gate("testSiem", t, () => ({ ok: true, status: 204 }), { ok: false, reason: "ssrf_blocked", status: 0 }),
      getRetention: (t: string) => gate("getRetention", t, () => ({ ok: true, days: self.mode === "badDays" ? self.days : 365, isDefault: true })),
      putRetention: (i: { tenantId: string; days: number | null }) => gate("putRetention", i, () => ({ ok: true, days: self.mode === "badDays" ? self.days : i.days }), { ok: false, reason: "invalid" }),
      status: (t: string) => gate("status", t, () => ({ ok: true, status: self.mode === "badCounts" ? self.counts : { backlog: 0, parkedRanges: 0 } })),
    } as unknown as AuditAdminPort;
    const resolveSession = { execute: async ({ token }: { token: string }) => Object.values(SESSIONS).find((x) => x.token === token)?.s ?? { ok: false } };
    const limiterOf = (bucket: BucketName) => ({ tryConsume: (key: string) => { this.limiterKeys.push(key); this.drawn.push(bucket); return !this.blocked.has(`${bucket}|${key}`); } });
    const limiter = limiterOf("write");
    const open = { tryConsume: () => true };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: resolveSession as never,
        logout: { execute: async () => undefined } as never,
        trustedProxyHops: 0,
        rateLimiters: { authIp: open, authEmail: open, auditTenant: limiter, auditExportTenant: limiterOf("export"), auditReadTenant: limiterOf("read"), auditSiemDeleteTenant: limiterOf("siem_delete"), ssoConfigTenant: open, inviteTenant: open },
        now: () => (this.clock += this.tickMs),
        audit: { emitter: { emit: (e: AuditEvent) => void this.emitted.push(e) }, admin: guardAuditAdmin(port, { timeoutMs: 40 }), exportLimits: this.limits },
        meter: { createCounter: (name: string) => ({ add: (n: number, a?: Record<string, string>) => void (name === "knowhow.accounts.audit.admin.reply" && n > 0 && this.replies.push(a)) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) } as never,
      }),
    );
    await new Promise<void>((r) => server.server.listen(0, "127.0.0.1", r));
    this.close = async () => { server.server.closeAllConnections(); await server.close(); };
    this.base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    // The same host with no audit facet installed.
    const bare = createAccountsServer(buildDeps({ resolveSession: resolveSession as never, logout: { execute: async () => undefined } as never, trustedProxyHops: 0, rateLimiters: { authIp: open, authEmail: open, auditTenant: limiter, ssoConfigTenant: open, inviteTenant: open } }));
    await new Promise<void>((r) => bare.server.listen(0, "127.0.0.1", r));
    this.closers.push(async () => { bare.server.closeAllConnections(); await bare.close(); });
    this.bareBase = `http://127.0.0.1:${(bare.server.address() as AddressInfo).port}`;
  }
  async afterRun() {
    for (const c of this.closers) await c();
    await this.close?.();
    for (const r of this.restore.splice(0)) r();
  }

  private async call(who: Who, method: string, path: string, body?: unknown, opts: { raw?: string; base?: string; absolute?: boolean; headers?: Record<string, string> } = {}) {
    const token = who === "none" ? undefined : who === "bad" ? "tok-bad" : SESSIONS[who].token;
    const res = await fetch(`${opts.base ?? this.base}${opts.absolute ? "" : P}${path}`, {
      method,
      headers: { ...(token && { cookie: `knowhow_session=${token}` }), "content-type": "application/json", "x-tenant-id": "tenant-b", ...opts.headers },
      ...(opts.raw !== undefined ? { body: opts.raw } : body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(12_000),
    }).catch((e: unknown) => { this.violations.push(`${method} ${path}: no answer (${String(e)})`); return undefined; });
    if (res === undefined) return { status: 0, text: "", type: "" };
    const text = await res.text().catch(() => "");
    this.responses.push(text);
    return { status: res.status, text, type: res.headers.get("content-type") ?? "" };
  }

  private tenantFor(who: Who) { return who === "adminA" || who === "memberA" ? "tenant-a" : who === "adminB" ? "tenant-b" : undefined; }
  private role(who: Who) { return who === "adminA" || who === "adminB" ? "admin" : who === "memberA" ? "member" : undefined; }

  /** The role gate every route shares. Returns true when the caller was refused and the plugin must not have been called. */
  private refusal(label: string, who: Who, status: number, callsBefore: number): boolean {
    const want = this.role(who) === undefined ? 401 : this.role(who) === "member" ? 403 : 0;
    if (want === 0) return false;
    if (status !== want) this.violations.push(`${label}: status ${status}, expected ${want}`);
    if (this.portCalls.length !== callsBefore) this.violations.push(`${label}: a refused caller reached the plugin`);
    return true;
  }

  private checkTenants(label: string, from: number, tenant: string) {
    for (const c of this.portCalls.slice(from)) if (c.tenantId !== tenant) this.violations.push(`${label}: plugin saw tenant ${c.tenantId}, session is ${tenant}`);
  }

  actions() {
    const seed = action("seed", { tenant: Gen.choice(["tenant-a", "tenant-b"]), count: Gen.choice([0, 1, 7, 999, 1000, 1001, 2100]) }, ({ tenant, count }) => {
      this.store[tenant] = this.events(tenant, count);
    });

    const exportAll = action("export", { who: Gen.choice(WHO), mode: Gen.choice(MODES) }, async ({ who, mode }) => {
      this.mode = mode;
      const label = `export ${who}/${mode}`;
      const calls = this.portCalls.length; const emitted = this.emitted.length; const keys = this.limiterKeys.length;
      const got = await this.call(who, "GET", "/events/export.ndjson?tenantId=tenant-b");
      if (this.refusal(label, who, got.status, calls)) {
        if (this.limiterKeys.length !== keys) this.violations.push(`${label}: a refused caller drew from the rate bucket`);
        if (this.emitted.length !== emitted) this.violations.push(`${label}: a refused export was recorded`);
        return;
      }
      const tenant = this.tenantFor(who)!;
      this.checkTenants(label, calls, tenant);
      const mine = this.store[tenant] ?? [];
      const exportEvents = this.emitted.slice(emitted).filter((e) => e.action === "audit.export");
      if (got.status !== 200) {
        if (mode === "ok") this.violations.push(`${label}: status ${got.status}`);
        else if (got.status !== 503 || !got.type.includes("json") || !got.text.includes("audit_unavailable")) this.violations.push(`${label}: not a clean 503: ${got.status} ${got.type}`);
        if (exportEvents.length !== 0) this.violations.push(`${label}: an export that did not start was recorded`);
        return;
      }
      if (mode === "down" || mode === "throw" || mode === "hang") { this.violations.push(`${label}: 200 although the plugin is unavailable`); return; }
      if (exportEvents.length !== 1) this.violations.push(`${label}: ${exportEvents.length} audit.export events`);
      const lines = got.text.split("\n");
      if (lines.pop() !== "") this.violations.push(`${label}: the stream does not end with a newline`);
      const ids: string[] = [];
      let errorLine = false;
      for (const line of lines) {
        let o: Record<string, unknown>;
        try { o = JSON.parse(line); } catch { this.violations.push(`${label}: a line is not JSON`); return; }
        if (o.error === "unavailable") { errorLine = true; continue; }
        if (typeof o.eventId !== "string" || o.tenantId !== tenant || "leak" in o) this.violations.push(`${label}: a line has the wrong shape or tenant: ${line.slice(0, 80)}`);
        ids.push(String(o.eventId));
      }
      const want = mine.map((e) => e.eventId);
      if (mode === "midFail" && mine.length > 1000) {
        if (!errorLine || JSON.stringify(ids) !== JSON.stringify(want.slice(0, 1000))) this.violations.push(`${label}: a failure after the first page was not marked, or lost the first page (${ids.length} ids, error line ${errorLine})`);
      } else if (errorLine || JSON.stringify(ids) !== JSON.stringify(want)) this.violations.push(`${label}: ${ids.length} events exported, expected exactly ${want.length}, in order`);
    });

    const walk = action("walk", { who: Gen.choice(["adminA", "adminB"] as const), limit: Gen.int(50, 1000), spoof: Gen.bool() }, async ({ who, limit, spoof }) => {
      this.mode = "ok";
      const tenant = this.tenantFor(who)!;
      const calls = this.portCalls.length;
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 80; guard++) {
        const got = await this.call(who, "GET", `/events?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}${spoof ? "&tenantId=tenant-b" : ""}`);
        if (got.status !== 200) { this.violations.push(`walk ${who}: status ${got.status}`); return; }
        const page = JSON.parse(got.text) as { events: Array<Record<string, unknown>>; nextCursor?: string };
        if (page.events.length > limit) this.violations.push(`walk ${who}: ${page.events.length} events for limit ${limit}`);
        for (const e of page.events) { ids.push(String(e.eventId)); if ("leak" in e || e.tenantId !== tenant) this.violations.push(`walk ${who}: bad event ${JSON.stringify(e).slice(0, 80)}`); }
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
      this.checkTenants(`walk ${who}`, calls, tenant);
      if (JSON.stringify(ids) !== JSON.stringify((this.store[tenant] ?? []).map((e) => e.eventId))) this.violations.push(`walk ${who} limit ${limit}: ${ids.length} events seen, expected ${(this.store[tenant] ?? []).length} exactly once each, in order`);
    });

    const badQuery = action("badQuery", { q: Gen.choice(["limit=0", "limit=1001", "limit=abc", "limit=1.5", "limit=-1", "from=yesterday", "to=2026-13-45T00:00:00Z", "cursor=", "from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z", `cursor=${"x".repeat(513)}`]), path: Gen.choice(["/events", "/events/export.ndjson"]) }, async ({ q, path }) => {
      this.mode = "ok";
      const calls = this.portCalls.length;
      const got = await this.call("adminA", "GET", `${path}?${q}`);
      // The export pages itself and never parses `limit`: a bad one streams normally there (one plugin call per page), and is a 400 only on the page route.
      if (path.includes("export") && q.startsWith("limit=")) {
        if (got.status !== 200) this.violations.push(`badQuery ${path}?${q}: the export refused a limit it ignores (${got.status})`);
        return;
      }
      if (got.status !== 400 || this.portCalls.length !== calls) this.violations.push(`badQuery ${path}?${q}: status ${got.status}, plugin calls ${this.portCalls.length - calls}`);
    });

    // An export started cross-site (Sec-Fetch-Site: cross-site, which a Lax session cookie does not stop) is a 403 `forbidden` after the role check: no plugin call, no bucket draw, nothing recorded.
    // Every other value of the header, and its absence, starts the export as usual; a refused role or session still answers 403 or 401 first.
    const crossSite = action("crossSite", { who: Gen.choice(WHO), site: Gen.choice(["cross-site", "same-site", "same-origin", "none", undefined] as const), mode: Gen.choice(["ok", "down"] as Mode[]) }, async ({ who, site, mode }) => {
      this.mode = mode;
      const label = `crossSite ${who} ${String(site)}/${mode}`;
      const calls = this.portCalls.length; const keys = this.limiterKeys.length; const emitted = this.emitted.length;
      const got = await this.call(who, "GET", "/events/export.ndjson", undefined, { headers: site === undefined ? {} : { "sec-fetch-site": site } });
      if (this.refusal(label, who, got.status, calls)) return;
      if (site === "cross-site") {
        if (got.status !== 403 || !got.type.includes("json") || !got.text.includes("forbidden")) this.violations.push(`${label}: ${got.status} ${got.type} ${got.text.slice(0, 60)}`);
        if (this.portCalls.length !== calls || this.limiterKeys.length !== keys || this.emitted.length !== emitted) this.violations.push(`${label}: a cross-site export reached the plugin, drew a token or was recorded`);
      } else if (mode === "ok" && got.status !== 200) this.violations.push(`${label}: status ${got.status}`);
    });

    const putSiem = action("putSiem", { who: Gen.choice(WHO), variant: Gen.choice(["valid", "valid", "http", "short", "extraTenant", "extraField", "noEnabled"]) }, async ({ who, variant }) => {
      this.mode = "ok";
      const secret = `PLANTED-HMAC-${++this.n}-0123456789`;
      const bearer = `PLANTED-BEARER-${this.n}`;
      this.planted.push(secret, bearer);
      const body: Record<string, unknown> = { url: "https://siem.example/in", hmacSecret: secret, bearerToken: bearer, enabled: true };
      if (variant === "http") body.url = "http://siem.example/in";
      if (variant === "short") body.hmacSecret = "short";
      if (variant === "extraTenant") body.tenantId = "tenant-b";
      if (variant === "extraField") body.admin = true;
      if (variant === "noEnabled") delete body.enabled;
      const label = `putSiem ${who}/${variant}`;
      const calls = this.portCalls.length; const keys = this.limiterKeys.length;
      const got = await this.call(who, "PUT", "/siem", body);
      if (this.refusal(label, who, got.status, calls)) {
        if (this.limiterKeys.length !== keys) this.violations.push(`${label}: a refused caller drew from the rate bucket`);
        return;
      }
      if (variant === "valid") {
        if (got.status !== 200) this.violations.push(`${label}: status ${got.status}`);
        this.checkTenants(label, calls, this.tenantFor(who)!);
        if (this.portCalls.length !== calls + 1) this.violations.push(`${label}: ${this.portCalls.length - calls} plugin calls`);
      } else if (got.status !== 400 || this.portCalls.length !== calls) this.violations.push(`${label}: invalid body gave ${got.status} and ${this.portCalls.length - calls} plugin calls`);
    });

    const retention = action("retention", { who: Gen.choice(["adminA", "adminB", "memberA"] as const) }, async ({ who }) => {
      this.mode = "ok";
      // Every boundary on each call: a one-off off-by-one in the allowed range cannot hide behind the generator.
      for (const days of [null, 29, 30, 365, 3650, 3651, 0, -1, 1.5, "30", true] as unknown[]) {
      const label = `retention ${who}/${JSON.stringify(days)}`;
      const calls = this.portCalls.length;
      const got = await this.call(who, "PUT", "/retention", { days });
      if (this.refusal(label, who, got.status, calls)) return;
      const valid = days === null || (typeof days === "number" && Number.isInteger(days) && days >= 30 && days <= 3650);
      if (valid && (got.status !== 200 || JSON.parse(got.text).days !== days)) this.violations.push(`${label}: status ${got.status}`);
      if (!valid && (got.status !== 400 || this.portCalls.length !== calls)) this.violations.push(`${label}: invalid days gave ${got.status} and ${this.portCalls.length - calls} plugin calls`);
      this.checkTenants(label, calls, this.tenantFor(who)!);
      }
    });

    const exhaust = action("exhaust", { tenant: Gen.choice(["tenant-a", "tenant-b"]), bucket: Gen.choice(BUCKETS) }, async ({ tenant, bucket }) => {
      this.mode = "ok";
      this.blocked.add(`${bucket}|tenant:${tenant}`);
      const adminOf = tenant === "tenant-a" ? "adminA" : "adminB";
      const otherAdmin = tenant === "tenant-a" ? "adminB" : "adminA";
      const probes: Array<[BucketName, string, string, unknown?]> = [
        ["write", "PUT", "/retention", { days: 90 }], ["write", "POST", "/siem/test"], ["siem_delete", "DELETE", "/siem"], ["export", "GET", "/events/export.ndjson"],
        ["read", "GET", "/events"], ["read", "GET", "/status"], ["read", "GET", "/siem"], ["read", "GET", "/retention"],
      ];
      for (const [b, method, path, body] of probes) {
        const calls = this.portCalls.length;
        const got = await this.call(adminOf, method, path, body);
        const limited = b === bucket;
        if (limited && (got.status !== 429 || !got.text.includes("rate_limited") || this.portCalls.length !== calls)) this.violations.push(`exhaust ${bucket} of ${tenant}: ${method} ${path} gave ${got.status} with ${this.portCalls.length - calls} plugin calls`);
        if (!limited && got.status === 429) this.violations.push(`exhaust ${bucket} of ${tenant}: ${method} ${path} of the ${b} bucket was rate limited`);
        const other = await this.call(otherAdmin, method, path, body);
        if (other.status === 429) this.violations.push(`exhaust ${bucket} of ${tenant}: the other tenant was rate limited on ${path}`);
      }
      this.blocked.clear();
    });

    // A plugin that lists an event of another tenant: the list and the export are a clean 503 with nothing of it in the response, and no audit.export is recorded.
    const foreign = action("foreignTenantEvents", { who: Gen.choice(["adminA", "adminB"] as Who[]), route: Gen.choice(["/events", "/events/export.ndjson"]) }, async ({ who, route }) => {
      this.mode = "foreign";
      const before = this.emitted.length;
      const got = await this.call(who, "GET", route);
      this.mode = "ok";
      const label = `foreignTenantEvents ${who} ${route}`;
      if (got.status !== 503 || !got.type.includes("json") || !got.text.includes("audit_unavailable")) this.violations.push(`${label}: ${got.status} ${got.type} ${got.text.slice(0, 60)}`);
      if (got.text.includes("PLANTED-FOREIGN") || got.text.includes("tenant-other")) this.violations.push(`${label}: the other tenant's event reached the response`);
      if (this.emitted.length !== before) this.violations.push(`${label}: an audit event was recorded for a refused export`);
    });

    // A page that overruns the limit, loops on a cursor, is empty with a cursor, or carries an out-of-bounds action, outcome or status: a clean 503, nothing of it relayed;
    // a stuck cursor after a good first page ends the export with an error line instead, and no event of the bad page is written.
    const badPage = action("badPage", { who: Gen.choice(["adminA", "adminB"] as Who[]), kind: Gen.choice([...BAD_KINDS]), route: Gen.choice(["/events", "/events?limit=1", "/events?cursor=c1", "/events/export.ndjson"]) }, async ({ who, kind, route }) => {
      this.badKind = kind;
      this.mode = "badPage";
      const before = this.emitted.length;
      const got = await this.call(who, "GET", route);
      this.mode = "ok";
      const label = `badPage ${kind} ${who} ${route}`;
      const isExport = route.includes("export");
      // `stuck` repeats the cursor it was sent: harmless on a first page (no cursor sent), refused when the caller sent one, and on the export it ends the stream after the first page.
      const refusedAtOnce = kind !== "stuck" || route === "/events?cursor=c1";
      if (refusedAtOnce) {
        if (got.status !== 503 || !got.type.includes("json") || !got.text.includes("audit_unavailable")) this.violations.push(`${label}: ${got.status} ${got.type} ${got.text.slice(0, 60)}`);
      } else if (isExport) {
        if (got.status !== 200 || !got.text.trimEnd().endsWith('{"error":"unavailable"}')) this.violations.push(`${label}: ${got.status} ${got.text.slice(-60)}`);
      } else if (got.status !== 200) this.violations.push(`${label}: a first page with a moving cursor was refused (${got.status})`);
      if (got.text.includes("forged") || got.text.includes("maybe")) this.violations.push(`${label}: the bad event reached the response`);
      if (isExport && refusedAtOnce && this.emitted.length !== before) this.violations.push(`${label}: an audit event was recorded for a refused export`);
    });

    // A status whose counts are not whole numbers of at least 0 (a plugin bug): a clean 503, never relayed.
    const badCounts = action("badCounts", { who: Gen.choice(["adminA", "adminB"] as Who[]), backlog: Gen.choice([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null, 0, 7]), parked: Gen.choice([-2, 0.5, Number.NaN, "x", undefined, 0, 4]) }, async ({ who, backlog, parked }) => {
      this.mode = "badCounts";
      this.counts = { backlog, parkedRanges: parked };
      const got = await this.call(who, "GET", "/status");
      this.mode = "ok";
      const whole = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0;
      const label = `badCounts ${who} ${String(backlog)}/${String(parked)}`;
      if (whole(backlog) && whole(parked)) { if (got.status !== 200) this.violations.push(`${label}: ${got.status}, expected 200`); }
      else if (got.status !== 503 || !got.text.includes("audit_unavailable")) this.violations.push(`${label}: ${got.status} ${got.text.slice(0, 60)}`);
    });

    // A retention reply outside what the host itself accepts (a plugin bug): a clean 503 on GET and PUT, never relayed.
    const badDays = action("badDays", { who: Gen.choice(["adminA", "adminB"] as Who[]), days: Gen.choice([-1, 0, 29, 3651, 1.5, Number.NaN, "90", undefined, null, 30, 365, 3650]) }, async ({ who, days }) => {
      this.mode = "badDays";
      this.days = days;
      const got = [await this.call(who, "GET", "/retention"), await this.call(who, "PUT", "/retention", { days: 90 })];
      this.mode = "ok";
      const good = days === null || (typeof days === "number" && Number.isInteger(days) && days >= 30 && days <= 3650);
      for (const g of got) {
        const label = `badDays ${who} ${String(days)}`;
        if (good) { if (g.status !== 200) this.violations.push(`${label}: ${g.status}, expected 200`); }
        else if (g.status !== 503 || !g.text.includes("audit_unavailable")) this.violations.push(`${label}: ${g.status} ${g.text.slice(0, 60)}`);
      }
    });

    // from and to reach the plugin in canonical form (toISOString, three fraction digits), whatever valid form the caller wrote, so a plugin that compares text orders them right.
    const range = action("range", { who: Gen.choice(["adminA", "adminB"] as Who[]), path: Gen.choice(["/events", "/events/export.ndjson"]), from: Gen.choice([undefined, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.5Z", "2026-01-01T00:00:00.50Z", "2026-01-01T00:00:00.500Z"]), to: Gen.choice([undefined, "2026-02-01T00:00:00Z", "2026-02-01T00:00:00.500Z", "2026-02-01T00:00:00.7Z"]) }, async ({ who, path, from, to }) => {
      this.mode = "ok";
      this.ranges = [];
      const qs = [from && `from=${from}`, to && `to=${to}`].filter(Boolean).join("&");
      const got = await this.call(who, "GET", `${path}?${qs}`);
      const label = `range ${who} ${path} ${String(from)}..${String(to)}`;
      const canon = (v: string | undefined) => (v === undefined ? undefined : new Date(v).toISOString());
      if (got.status !== 200) this.violations.push(`${label}: status ${got.status}`);
      const seen = this.ranges[0];
      if (!seen || seen.from !== canon(from) || seen.to !== canon(to)) this.violations.push(`${label}: the plugin saw ${JSON.stringify(seen)}`);
    });

    // Every route, every caller, plugin up: refusal by role, the documented body, the one port call for the session's tenant, a draw from the bucket only where documented.
    const matrix = action("matrix", { who: Gen.choice(WHO), route: Gen.choice(AUDIT_ROUTES), mode: Gen.choice(["ok", "ok", "down", "throw", "hang"] as Mode[]) }, async ({ who, route, mode }) => {
      this.mode = mode;
      const [method, path, name] = route;
      const label = `matrix ${who} ${method} ${path} (${mode})`;
      const calls = this.portCalls.length; const keys = this.limiterKeys.length;
      const body = name === "siemPut" ? { url: "https://siem.example/in", hmacSecret: "s".repeat(20), enabled: true } : name === "retPut" ? { days: 90 } : undefined;
      const got = await this.call(who, method, path, body);
      if (this.refusal(label, who, got.status, calls)) {
        if (this.limiterKeys.length !== keys) this.violations.push(`${label}: a refused caller drew from the rate bucket`);
        return;
      }
      this.checkTenants(label, calls, this.tenantFor(who)!);
      const pages = name === "export" && mode === "ok" ? Math.max(1, Math.ceil((this.store[this.tenantFor(who)!]?.length ?? 0) / 1000)) : 1;
      if (this.portCalls.length !== calls + pages) this.violations.push(`${label}: ${this.portCalls.length - calls} plugin calls, expected ${pages}`);
      if (this.limiterKeys.length !== keys + 1 || this.drawn[this.drawn.length - 1] !== BUCKET_OF[name]) this.violations.push(`${label}: ${this.limiterKeys.length - keys} bucket draws, last from ${this.drawn[this.drawn.length - 1]}, expected one from ${BUCKET_OF[name]}`);
      if (mode !== "ok") {
        // The plugin is down, throws or hangs: a clean 503 with a JSON body whatever the route.
        if (got.status !== 503 || !got.type.includes("json") || !got.text.includes("audit_unavailable")) this.violations.push(`${label} (${mode}): ${got.status} ${got.type} ${got.text.slice(0, 60)}`);
        return;
      }
      const want = name === "siemDel" ? 204 : 200;
      if (got.status !== want) { this.violations.push(`${label}: status ${got.status}, expected ${want}`); return; }
      if (name === "siemDel") { if (got.text !== "") this.violations.push(`${label}: a 204 with a body`); return; }
      if (name === "export") return;
      const j = JSON.parse(got.text) as Record<string, any>;
      const keysOf = (o: object) => Object.keys(o).sort().join(",");
      if (name === "siemGet" || name === "siemPut") { if (keysOf(j) !== "config" || keysOf(j.config) !== SIEM_KEYS.join(",")) this.violations.push(`${label}: body ${got.text.slice(0, 100)}`); }
      else if (name === "retGet") { if (keysOf(j) !== "days,isDefault" || j.days !== 365 || j.isDefault !== true) this.violations.push(`${label}: body ${got.text}`); }
      else if (name === "retPut") { if (keysOf(j) !== "days" || j.days !== 90) this.violations.push(`${label}: body ${got.text}`); }
      else if (name === "status") { if (keysOf(j) !== "backlog,parkedRanges") this.violations.push(`${label}: body ${got.text}`); }
      else if (name === "siemTest") { if (keysOf(j) !== "ok,status" || j.ok !== true || j.status !== 204) this.violations.push(`${label}: body ${got.text}`); }
      else if (name === "events") {
        const size = this.store[this.tenantFor(who)!]?.length ?? 0;
        if (keysOf(j) !== (size > 200 ? "events,nextCursor" : "events") || j.events.length !== Math.min(200, size) || j.events.some((e: Record<string, unknown>) => "leak" in e)) this.violations.push(`${label}: body shape ${keysOf(j)}, ${j.events.length} events for a store of ${size}`);
      }
      if (!got.type.includes("json")) this.violations.push(`${label}: content-type ${got.type}`);
    });

    // The plugin refuses in its own words: each refusal is the documented status, never a 200 and never a 500.
    const refusals = action("refusals", { route: Gen.choice(AUDIT_ROUTES) }, async ({ route }) => {
      this.mode = "refuse";
      const [method, path, name] = route;
      const label = `refusal ${method} ${path}`;
      const body = name === "siemPut" ? { url: "https://siem.example/in", hmacSecret: "s".repeat(20), enabled: true } : name === "retPut" ? { days: 90 } : undefined;
      const emitted = this.emitted.length;
      const got = await this.call("adminA", method, name === "events" || name === "export" ? `${path}?cursor=zz` : path, body);
      const want = name === "events" || name === "export" ? [400, "invalid_cursor"] : name === "siemPut" || name === "retPut" ? [400, "invalid_argument"] : name === "siemDel" ? [404, "not_found"] : name === "siemTest" ? [200, "ssrf_blocked"] : [503, "audit_unavailable"];
      if (got.status !== want[0] || !got.text.includes(String(want[1]))) this.violations.push(`${label}: ${got.status} ${got.text.slice(0, 80)}, expected ${want.join(" ")}`);
      if (name === "export" && this.emitted.length !== emitted) this.violations.push(`${label}: a refused export was recorded`);
      this.mode = "ok";
    });

    // A body that cannot be used never reaches the plugin; the answer is 400 (not JSON, not an object, empty) or 413 (over 64 KiB). The bucket is drawn only after the body has been validated, so none of these draws a token.
    const bodies = action("bodies", { route: Gen.choice(["siemPut", "retPut"]), raw: Gen.choice(["{", "", "null", "[]", '"text"', "123", '{"days":', "{}", `{"pad":"${"x".repeat(70_000)}"}`, "x".repeat(70_000)]) }, async ({ route, raw }) => {
      this.mode = "ok";
      const path = route === "siemPut" ? "/siem" : "/retention";
      const calls = this.portCalls.length; const keys = this.limiterKeys.length;
      const got = await this.call("adminA", "PUT", path, undefined, { raw });
      const want = raw.length > 65_536 ? 413 : 400;
      if (got.status !== want) this.violations.push(`body ${JSON.stringify(raw.slice(0, 20))}(${raw.length}) to ${path}: status ${got.status}, expected ${want}`);
      if (this.portCalls.length !== calls) this.violations.push(`body ${JSON.stringify(raw.slice(0, 20))} to ${path}: the plugin was called`);
      if (this.limiterKeys.length !== keys) this.violations.push(`body ${JSON.stringify(raw.slice(0, 20))} to ${path}: ${this.limiterKeys.length - keys} bucket draws, a refused body costs none`);
    });

    // No plugin installed: 404 audit_unavailable for everyone, before authentication; nothing is called or recorded. Just outside the prefix it is the ordinary 404.
    const noPlugin = action("noPlugin", { who: Gen.choice(WHO), route: Gen.choice(AUDIT_ROUTES), deeper: Gen.choice(["", "/x", "/events/../siem"]) }, async ({ who, route, deeper }) => {
      const [method, path] = route;
      const calls = this.portCalls.length; const emitted = this.emitted.length;
      const got = await this.call(who, method, `${P}${path}${deeper}`, method === "PUT" ? {} : undefined, { base: this.bareBase, absolute: true });
      if (got.status !== 404 || !got.text.includes("audit_unavailable") || !got.type.includes("json")) this.violations.push(`no plugin: ${who} ${method} ${path}${deeper} answered ${got.status} ${got.text.slice(0, 60)}`);
      for (const outside of [P, `${A}/auditx/events`, `${A}/audi`]) {
        const o = await this.call(who, "GET", outside, undefined, { base: this.bareBase, absolute: true });
        if (o.status !== 404 || !o.text.includes("not_found")) this.violations.push(`no plugin: ${outside} answered ${o.status} ${o.text.slice(0, 60)}`);
      }
      if (this.portCalls.length !== calls || this.emitted.length !== emitted) this.violations.push("no plugin: the plugin was called or an event recorded");
    });

    // Odd paths against the live routes: the server routes on the normalised pathname exactly as the table says, everything else is the ordinary 404, a huge request line is refused, and the server stays up.
    const probe = action("probe", { path: Gen.choice(["/events/", "//events", "/events/../siem", "/events/%2e%2e/retention", "/events%2Fexport.ndjson", "/EVENTS", "/events/\u00e9\u20ac", "/siem/test/", "/nothing", "/", "/events?" + "a=b&".repeat(2500), "/siem/./test"]), method: Gen.choice(["GET", "POST", "DELETE", "PUT", "HEAD", "OPTIONS", "PATCH"]) }, async ({ path, method }) => {
      this.mode = "ok";
      const calls = this.portCalls.length;
      const raw = `${P}${encodeURI(path)}`;
      const got = await new Promise<{ status: number; text: string }>((resolve) => {
        const req = httpRequest(`${this.base}${raw}`, { method, agent: false, headers: { cookie: `knowhow_session=${SESSIONS.adminA.token}`, "content-length": method === "PUT" || method === "POST" || method === "PATCH" ? "2" : "0", connection: "close", "content-type": "application/json" } }, (res) => {
          const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", () => resolve({ status: 0, text: "" }));
        req.end(method === "PUT" || method === "POST" || method === "PATCH" ? "{}" : undefined);
      });
      const pathname = new URL(raw, "https://internal").pathname;
      const rel = pathname.startsWith(`${P}/`) ? pathname.slice(P.length) : undefined;
      const routed = rel !== undefined && AUDIT_ROUTES.some(([m, p]) => m === method && p === rel);
      if (routed) {
        if (got.status === 0 || got.status >= 500 || got.status === 404) this.violations.push(`probe ${method} ${raw.slice(0, 70)}: routed to ${rel} but answered ${got.status}`);
      } else if (got.status !== 404 || (method !== "HEAD" && !got.text.includes("not_found"))) this.violations.push(`probe ${method} ${raw.slice(0, 70)}: not a route (${pathname.slice(0, 50)}) but answered ${got.status} ${got.text.slice(0, 50)}`);
      if (!routed && this.portCalls.length !== calls) this.violations.push(`probe ${method} ${raw.slice(0, 70)}: the plugin was called for a path that is not a route`);
      const alive = await this.call("adminA", "GET", "/status");
      if (alive.status !== 200) this.violations.push(`probe ${method} ${raw.slice(0, 70)}: the server did not answer afterwards (${alive.status})`);
    });

    // The export stops at the event or time cap after a whole page, with a resume cursor; a resumed export carries on exactly where it stopped.
    const caps = action("caps", { who: Gen.choice(["adminA", "adminB"] as const), maxEvents: Gen.choice([1, 999, 1000, 1001, 2000, 5_000_000]), tick: Gen.choice([0, 0, 250_000, 400_000, 700_000]) }, async ({ who, maxEvents, tick }) => {
      this.mode = "ok";
      this.limits.maxEvents = maxEvents; this.tickMs = tick;
      const tenant = this.tenantFor(who)!;
      const all = this.store[tenant] ?? [];
      const label = `caps ${who} maxEvents=${maxEvents} tick=${tick} (${all.length} events)`;
      const emitted = this.emitted.length;
      const got = await this.call(who, "GET", "/events/export.ndjson");
      this.limits.maxEvents = 5_000_000; this.tickMs = 0;
      if (got.status !== 200) { this.violations.push(`${label}: status ${got.status}`); return; }
      let page = 1;
      while (page * 1000 < all.length && !(page * 1000 >= maxEvents || page * tick >= this.limits.maxMs)) page++;
      const cut = page * 1000 < all.length;
      const lines = got.text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
      const ids = lines.filter((l) => "eventId" in l).map((l) => String(l.eventId));
      const wantIds = all.slice(0, cut ? page * 1000 : all.length).map((e) => e.eventId);
      if (JSON.stringify(ids) !== JSON.stringify(wantIds)) this.violations.push(`${label}: ${ids.length} events exported, expected ${wantIds.length}`);
      const last = lines[lines.length - 1];
      if (cut) {
        if (last?.truncated !== true || last.nextCursor !== `c${page * 1000}` || lines.length !== wantIds.length + 1) this.violations.push(`${label}: no truncation line with cursor c${page * 1000}: ${JSON.stringify(last)}`);
        const rest = await this.call(who, "GET", `/events/export.ndjson?cursor=c${page * 1000}`);
        const restIds = rest.text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => "eventId" in l).map((l) => String(l.eventId));
        if (JSON.stringify(restIds) !== JSON.stringify(all.slice(page * 1000).map((e) => e.eventId))) this.violations.push(`${label}: the resumed export did not carry on from the cursor`);
      } else if (lines.some((l) => "truncated" in l)) this.violations.push(`${label}: truncated although the whole store fit`);
      if (this.emitted.slice(emitted).filter((e) => e.action === "audit.export").length !== (cut ? 2 : 1)) this.violations.push(`${label}: wrong number of audit.export events`);
    });

    // The client leaves in the middle of an export: one audit.export, no crash, the next request is answered.
    const leave = action("leave", { who: Gen.choice(["adminA", "adminB"] as const) }, async ({ who }) => {
      this.mode = "ok";
      // Several MB of events (a stored event is held to small bounds, so it takes many), more than the socket buffers hold, so the server is waiting for the client to drain when the client goes.
      const tenant = this.tenantFor(who)!;
      const kept = this.store[tenant];
      this.store[tenant] = this.events(tenant, 20_000);
      const emitted = this.emitted.length;
      await new Promise<void>((resolve) => {
        const req = httpRequest(`${this.base}${P}/events/export.ndjson`, { method: "GET", agent: false, headers: { cookie: `knowhow_session=${SESSIONS[who].token}`, connection: "close" } }, (res) => {
          res.once("data", () => res.destroy());
          res.on("error", () => resolve()); res.on("close", () => resolve());
        });
        req.on("error", () => resolve());
        req.end();
      });
      for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
      if (kept) this.store[tenant] = kept;
      const n = this.emitted.slice(emitted).filter((e) => e.action === "audit.export").length;
      if (n !== 1) this.violations.push(`leave ${who}: ${n} audit.export events`);
      const alive = await this.call(who, "GET", "/status");
      if (alive.status !== 200) this.violations.push(`leave ${who}: the server did not answer afterwards (${alive.status})`);
    });
    return [seed, exportAll, foreign, badPage, badCounts, badDays, range, walk, badQuery, crossSite, putSiem, retention, exhaust, matrix, refusals, bodies, noPlugin, probe, caps, leave];
  }

  check(c: C) {
    const out = this.responses.join("\n") + JSON.stringify(this.emitted);
    for (const s of this.planted) if (out.includes(s)) this.violations.push(`secret ${s} reached a response or an audit event`);
    if (out.includes("PLANTED-EXTRA-FIELD")) this.violations.push("an extra plugin field reached a response");
    for (const t of Object.values(SESSIONS).map((x) => x.token)) if (JSON.stringify(this.emitted).includes(t)) this.violations.push("a session token reached an event");
    // `audit.admin.reply`: closed labels, and each fault result only when the model made that fault (it never sends a reply of the wrong shape, and a throw or hang is `plugin_unavailable`).
    const METHODS = ["list", "exportList", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"];
    const RESULTS = ["ok", "plugin_unavailable", "malformed", "foreign_tenant", "out_of_bounds"];
    for (const a of this.replies) {
      if (a === undefined || !METHODS.includes(a.method ?? "") || !RESULTS.includes(a.result ?? "") || Object.keys(a).length !== 2) this.violations.push(`reply counter attributes ${JSON.stringify(a)}`);
    }
    const seen = (r: string) => this.replies.some((a) => a?.result === r);
    if (seen("malformed") && !this.modesSeen.has("badPage")) this.violations.push("a reply was counted malformed although the model never sends one");
    if (seen("foreign_tenant") && !this.modesSeen.has("foreign")) this.violations.push("foreign_tenant counted with no foreign event");
    if (seen("out_of_bounds") && !this.modesSeen.has("badDays") && !this.modesSeen.has("badCounts") && !this.modesSeen.has("badPage")) this.violations.push("out_of_bounds counted with no out-of-bounds reply");
    if (seen("plugin_unavailable") && !["down", "throw", "hang", "midFail", "refuse"].some((m) => this.modesSeen.has(m as Mode))) this.violations.push("plugin_unavailable counted with the plugin healthy");
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditAdminRoutesLaw());
