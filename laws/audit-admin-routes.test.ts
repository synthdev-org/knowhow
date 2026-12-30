// lexlegis law (high level): the host's audit management routes (/api/accounts/audit/*) over a model plugin store (docs/tenant-guides/audit-export.md).
// The REAL accounts HTTP server runs on a loopback socket with the REAL guardAuditAdmin (40 ms budget) around a model AuditAdminPort that keeps events per
// tenant, with cursor paging, and may be down, throwing, hanging, or failing after its first page. Sessions: admin and member of tenant A, admin of tenant B, a bad token, none.
// The model events are hostile (newline, U+2028, quotes in text fields) and carry an extra field no DTO may carry.
// Properties:
//  - the tenant the plugin sees is always the session's tenant, never a `tenantId` in the query, a header or a body;
//  - a member (403) and an unauthenticated caller (401) reach the plugin with nothing, and a refused member does not draw from the admin's rate bucket;
//  - the export streams every event of the session's tenant exactly once, in order, one JSON object per line (no event of another tenant, no extra field),
//    and records exactly one `audit.export` event when it answers 200 and none when it answers anything else;
//  - a plugin that is down, throws or hangs before the first page is a clean 503 `audit_unavailable` with a JSON body, never a half-written 200;
//    a plugin that fails after the first page ends the stream with an error line after the first full page;
//  - paging through `events` with any limit visits every event of the tenant exactly once;
//  - invalid input (limit out of range, malformed dates, empty cursor, from after to, strict-body extras, non-https url, short secret, bad retention days) is a 400 and the plugin is not called;
//  - an exhausted tenant bucket is a 429 with no plugin call and does not affect the other tenant;
//  - an HMAC secret or bearer token sent to the plugin never appears in any response or in any emitted audit event.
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
type Mode = "ok" | "down" | "throw" | "hang" | "midFail";
const MODES: Mode[] = ["ok", "ok", "down", "throw", "hang", "midFail"];
const P = "/api/accounts/audit";
const HOSTILE = ["POST /x\ny", "a\u2028b\u2029c", 'q"uote', "back\\slash", "</script>", "caf\u00e9 \u202e"];

class AuditAdminRoutesLaw extends Law {
  base = "";
  close: (() => Promise<void>) | undefined;
  mode: Mode = "ok";
  store: Record<string, StoredAuditEvent[]> = {};
  portCalls: Array<{ method: string; tenantId: string }> = [];
  emitted: AuditEvent[] = [];
  limiterKeys: string[] = [];
  blocked = new Set<string>();
  responses: string[] = [];
  planted: string[] = [];
  violations: string[] = [];
  n = 0;
  restore: Array<() => void> = [];

  override runs() { return 12; }
  override maxActions() { return 8; }

  private events(tenant: string, count: number): StoredAuditEvent[] {
    return Array.from({ length: count }, (_, i) => ({
      schemaVersion: 1 as const, eventId: `${tenant}-${i}`, occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01.000Z", tenantId: tenant,
      actor: { userId: "u", role: "admin" as const }, action: HOSTILE[i % HOSTILE.length] ?? "x", outcome: "success" as const, status: 200, targetIds: [],
      leak: "PLANTED-EXTRA-FIELD",
    })) as StoredAuditEvent[];
  }

  private tenantOf(first: unknown) { return typeof first === "string" ? first : (first as { tenantId: string }).tenantId; }

  async given() {
    this.mode = "ok"; this.store = { "tenant-a": this.events("tenant-a", 2100), "tenant-b": this.events("tenant-b", 1001) }; this.portCalls = []; this.emitted = []; this.limiterKeys = []; this.blocked = new Set();
    this.responses = []; this.planted = []; this.violations = []; this.n = 0;
    for (const k of ["warn", "error", "info"] as const) {
      const orig = console[k];
      console[k] = () => undefined;
      this.restore.push(() => { console[k] = orig; });
    }
    const self = this;
    const unavailable = { ok: false, reason: "unavailable" };
    const gate = async (method: string, first: unknown, ok: () => unknown) => {
      self.portCalls.push({ method, tenantId: self.tenantOf(first) });
      if (self.mode === "throw") throw new Error("plugin exploded");
      if (self.mode === "hang") return await new Promise<never>(() => undefined);
      if (self.mode === "down") return unavailable;
      return ok();
    };
    const siem = (s: string) => ({ url: s, enabled: true, hasSecret: true, hasBearerToken: true, createdAt: "t", updatedAt: "t" });
    const port = {
      list: (input: { tenantId: string; cursor?: string; limit: number }) =>
        gate("list", input, () => {
          if (self.mode === "midFail" && input.cursor !== undefined) return unavailable;
          const all = self.store[input.tenantId] ?? [];
          let from = 0;
          if (input.cursor !== undefined) {
            if (!/^c\d+$/.test(input.cursor)) return { ok: false, reason: "invalid_cursor" };
            from = Number(input.cursor.slice(1));
          }
          const events = all.slice(from, from + input.limit);
          return { ok: true, events, ...(from + input.limit < all.length ? { nextCursor: `c${from + input.limit}` } : {}) };
        }),
      getSiem: (t: string) => gate("getSiem", t, () => ({ ok: true, config: siem("https://siem.example/in") })),
      putSiem: (i: { tenantId: string; url: string }) => gate("putSiem", i, () => ({ ok: true, config: siem(i.url) })),
      deleteSiem: (t: string) => gate("deleteSiem", t, () => ({ ok: true })),
      testSiem: (t: string) => gate("testSiem", t, () => ({ ok: true, status: 204 })),
      getRetention: (t: string) => gate("getRetention", t, () => ({ ok: true, days: 365, isDefault: true })),
      putRetention: (i: { tenantId: string; days: number | null }) => gate("putRetention", i, () => ({ ok: true, days: i.days })),
      status: (t: string) => gate("status", t, () => ({ ok: true, status: { backlog: 0, parkedRanges: 0 } })),
    } as unknown as AuditAdminPort;
    const resolveSession = { execute: async ({ token }: { token: string }) => Object.values(SESSIONS).find((x) => x.token === token)?.s ?? { ok: false } };
    const limiter = { tryConsume: (key: string) => { this.limiterKeys.push(key); return !this.blocked.has(key); } };
    const open = { tryConsume: () => true };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: resolveSession as never,
        logout: { execute: async () => undefined } as never,
        trustedProxyHops: 0,
        rateLimiters: { authIp: open, authEmail: open, auditTenant: limiter, ssoConfigTenant: open, inviteTenant: open },
        audit: { emitter: { emit: (e: AuditEvent) => void this.emitted.push(e) }, admin: guardAuditAdmin(port, { timeoutMs: 40 }) },
      }),
    );
    await new Promise<void>((r) => server.server.listen(0, "127.0.0.1", r));
    this.close = async () => { server.server.closeAllConnections(); await server.close(); };
    this.base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  }
  async afterRun() {
    await this.close?.();
    for (const r of this.restore.splice(0)) r();
  }

  private async call(who: Who, method: string, path: string, body?: unknown) {
    const token = who === "none" ? undefined : who === "bad" ? "tok-bad" : SESSIONS[who].token;
    const res = await fetch(`${this.base}${P}${path}`, {
      method,
      headers: { ...(token && { cookie: `knowhow_session=${token}` }), "content-type": "application/json", "x-tenant-id": "tenant-b" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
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
      const calls = this.portCalls.length;
      const got = await this.call("adminA", "GET", `${path}?${q}`);
      if (got.status !== 400 || this.portCalls.length !== calls) this.violations.push(`badQuery ${path}?${q}: status ${got.status}, plugin calls ${this.portCalls.length - calls}`);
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

    const exhaust = action("exhaust", { tenant: Gen.choice(["tenant-a", "tenant-b"]), reads: Gen.bool() }, async ({ tenant, reads }) => {
      this.mode = "ok";
      this.blocked.add(`tenant:${tenant}`);
      const adminOf = tenant === "tenant-a" ? "adminA" : "adminB";
      const otherAdmin = tenant === "tenant-a" ? "adminB" : "adminA";
      const calls = this.portCalls.length;
      const blocked = await this.call(adminOf, "PUT", "/retention", { days: 90 });
      const blockedExport = await this.call(adminOf, "GET", "/events/export.ndjson");
      if (blocked.status !== 429 || blockedExport.status !== 429 || this.portCalls.length !== calls) this.violations.push(`exhaust ${tenant}: ${blocked.status}/${blockedExport.status}, ${this.portCalls.length - calls} plugin calls`);
      const other = await this.call(otherAdmin, "PUT", "/retention", { days: 90 });
      if (other.status !== 200) this.violations.push(`exhaust ${tenant}: the other tenant got ${other.status}`);
      if (reads) {
        const status = await this.call(adminOf, "GET", "/status");
        if (status.status !== 200) this.violations.push(`exhaust ${tenant}: a status read is not rate limited but got ${status.status}`);
      }
      this.blocked.clear();
    });
    return [seed, exportAll, walk, badQuery, putSiem, retention, exhaust];
  }

  check(c: C) {
    const out = this.responses.join("\n") + JSON.stringify(this.emitted);
    for (const s of this.planted) if (out.includes(s)) this.violations.push(`secret ${s} reached a response or an audit event`);
    if (out.includes("PLANTED-EXTRA-FIELD")) this.violations.push("an extra plugin field reached a response");
    for (const t of Object.values(SESSIONS).map((x) => x.token)) if (JSON.stringify(this.emitted).includes(t)) this.violations.push("a session token reached an event");
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditAdminRoutesLaw());
