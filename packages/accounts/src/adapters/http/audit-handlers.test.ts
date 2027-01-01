// HTTP mapping of the audit routes plus the edge capture hook: real node:http socket, every use case and the plugin port faked.
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuditAdminPort, AuditEvent, StoredAuditEvent } from "@knowhow/tier1-ports";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InstallClaimedError } from "../../domain/errors.js";
import { PluginAuditEmitter } from "../../app/plugin-audit-emitter.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { buildDeps } from "./http-test-support.js";

const ADMIN = { ok: true as const, userId: "u1", tenantId: "tenant-1", role: "admin" as const, sessionId: "s-SECRET" };
const MEMBER = { ...ADMIN, userId: "u2", role: "member" as const };
const ID = "3f2a9c1e-8b7d-4e5f-9a10-1234567890ab";

const eid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stored = (n: number): StoredAuditEvent => ({
  schemaVersion: 1, eventId: eid(n), occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01.000Z", tenantId: "tenant-1",
  actor: { userId: ID, role: "admin" }, action: "POST /x", outcome: "success", status: 200, targetIds: [],
});

// Deterministic waits (rule 6): yield to the event loop a bounded number of times instead of sleeping for a fixed time.
const flush = async (rounds = 25) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };
// Wait until `read()` has stopped changing for `stable` consecutive loop turns, within a deadline.
async function quiesce(read: () => number, stable = 40, deadlineMs = 5_000): Promise<number> {
  const end = Date.now() + deadlineMs;
  let last = read();
  let same = 0;
  while (same < stable && Date.now() < end) {
    await new Promise((r) => setImmediate(r));
    const now = read();
    same = now === last ? same + 1 : 0;
    last = now;
  }
  return last;
}
const connectionsOpen = (server: { getConnections: (cb: (e: Error | null, n: number) => void) => void }) => new Promise<number>((r) => server.getConnections((_e, n) => r(n)));

function fakeAdmin(over: Partial<Record<keyof AuditAdminPort, unknown>> = {}) {
  const siem = { url: "https://siem.example/in", enabled: true, hasSecret: true, hasBearerToken: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" };
  return {
    list: vi.fn(async () => ({ ok: true, events: [stored(1), stored(2)] })),
    getSiem: vi.fn(async () => ({ ok: true, config: siem })),
    putSiem: vi.fn(async () => ({ ok: true, config: siem })),
    deleteSiem: vi.fn(async () => ({ ok: true })),
    testSiem: vi.fn(async () => ({ ok: true, status: 204 })),
    getRetention: vi.fn(async () => ({ ok: true, days: 365, isDefault: true })),
    putRetention: vi.fn(async () => ({ ok: true, days: 90 })),
    status: vi.fn(async () => ({ ok: true, status: { backlog: 3, parkedRanges: 0, lastError: "timeout" } })),
    ...over,
  } as unknown as AuditAdminPort & Record<string, ReturnType<typeof vi.fn>>;
}

describe("audit routes and edge capture", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.restoreAllMocks();
  });

  async function start(opts: { audit?: boolean; admin?: AuditAdminPort; session?: unknown; deps?: Partial<AccountsServerDeps>; exportLimits?: { maxEvents: number; maxMs: number; stallMs?: number }; emit?: (e: AuditEvent) => void } = {}) {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const events: AuditEvent[] = [];
    const admin = opts.admin ?? fakeAdmin();
    const audit = opts.audit === false ? undefined : { emitter: { emit: opts.emit ?? ((e: AuditEvent) => void events.push(e)) }, admin, ...(opts.exportLimits && { exportLimits: opts.exportLimits }) };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: { execute: vi.fn(async (i: { token: string }) => (i.token === "tok" ? (opts.session ?? ADMIN) : { ok: false })) } as never,
        ...(audit && { audit }),
        ...opts.deps,
      }),
    );
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const port = (server.server.address() as AddressInfo).port;
    const call = (method: string, path: string, body?: unknown, cookie: string | null = "knowhow_session=tok") =>
      fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(cookie && { cookie }), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { call, events, admin: admin as ReturnType<typeof fakeAdmin>, port, server };
  }

  describe("without a plugin", () => {
    it("answers 404 audit_unavailable on every audit route, before authentication", async () => {
      const { call } = await start({ audit: false });

      for (const [m, p] of [["GET", "/api/accounts/audit/events"], ["GET", "/api/accounts/audit/events/export.ndjson"], ["PUT", "/api/accounts/audit/siem"], ["GET", "/api/accounts/audit/status"]]) {
        const res = await call(m!, p!, undefined, null);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "audit_unavailable" });
      }
    });

    it("never calls res.on for a request", async () => {
      const onSpy = vi.spyOn((await import("node:http")).ServerResponse.prototype, "on");
      const { call } = await start({ audit: false });

      await call("POST", "/api/accounts/logout");

      expect(onSpy.mock.calls.filter(([e]) => e === "close")).toHaveLength(0);
    });
  });

  describe("management routes", () => {
    it("401 without a session, 403 for a member, and no port call either way", async () => {
      const a = await start();
      expect((await a.call("GET", "/api/accounts/audit/events", undefined, null)).status).toBe(401);
      await close?.();
      const b = await start({ session: MEMBER });

      expect((await b.call("GET", "/api/accounts/audit/events")).status).toBe(403);
      expect((await b.call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(403);
      expect(b.admin.list).not.toHaveBeenCalled();
      expect(b.admin.putRetention).not.toHaveBeenCalled();
    });

    it("lists a page with the tenant from the session and validated paging", async () => {
      const { call, admin } = await start();

      const res = await call("GET", "/api/accounts/audit/events?limit=5&from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00.500Z&cursor=abc&tenantId=evil");

      expect(res.status).toBe(200);
      expect(((await res.json()) as { events: unknown[] }).events).toHaveLength(2);
      expect(admin.list).toHaveBeenCalledWith({ tenantId: "tenant-1", limit: 5, cursor: "abc", from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.500Z" });
    });

    it("hands the plugin both bounds in canonical form, however many fraction digits the caller wrote", async () => {
      const { call, admin } = await start();

      await call("GET", "/api/accounts/audit/events?from=2026-01-01T00:00:00.5Z&to=2026-02-01T00:00:00Z");
      await call("GET", "/api/accounts/audit/events/export.ndjson?from=2026-01-01T00:00:00.50Z&to=2026-02-01T00:00:00.123Z");

      expect(admin.list).toHaveBeenNthCalledWith(1, expect.objectContaining({ from: "2026-01-01T00:00:00.500Z", to: "2026-02-01T00:00:00.000Z" }));
      expect(admin.list).toHaveBeenNthCalledWith(2, expect.objectContaining({ from: "2026-01-01T00:00:00.500Z", to: "2026-02-01T00:00:00.123Z" }));
    });

    it.each(["limit=0", "limit=1001", "limit=abc", "from=yesterday", "to=2026-13-01T00:00:00Z", "from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z", `cursor=${"x".repeat(513)}`])("answers 400 for %s before any port call", async (qs) => {
      const { call, admin } = await start();

      const res = await call("GET", `/api/accounts/audit/events?${qs}`);

      expect(res.status).toBe(400);
      expect(admin.list).not.toHaveBeenCalled();
    });

    it("maps invalid_cursor to 400 and a plugin outage to 503", async () => {
      const { call } = await start({ admin: fakeAdmin({ list: vi.fn(async () => ({ ok: false, reason: "invalid_cursor" })) }) });
      expect(await (await call("GET", "/api/accounts/audit/events?cursor=x")).json()).toEqual({ error: "invalid_cursor" });
      await close?.();
      const down = await start({ admin: fakeAdmin({ list: vi.fn(async () => ({ ok: false, reason: "unavailable" })) }) });

      const res = await down.call("GET", "/api/accounts/audit/events");

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "audit_unavailable" });
    });

    it("PUT siem validates, passes the secret to the plugin and never echoes it", async () => {
      const { call, admin } = await start();

      const ok = await call("PUT", "/api/accounts/audit/siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef-SECRET", bearerToken: "BEARER-SECRET", enabled: true });
      const text = await ok.text();

      expect(ok.status).toBe(200);
      expect(text).not.toContain("SECRET");
      expect(admin.putSiem).toHaveBeenCalledWith({ tenantId: "tenant-1", url: "https://siem.example/in", hmacSecret: "0123456789abcdef-SECRET", bearerToken: "BEARER-SECRET", enabled: true });
      expect(JSON.parse(text).config).toEqual({ url: "https://siem.example/in", enabled: true, hasSecret: true, hasBearerToken: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" });
    });

    it.each([
      ["http url", { url: "http://siem.example/in", hmacSecret: "0123456789abcdef", enabled: true }],
      ["short secret", { url: "https://siem.example/in", hmacSecret: "short", enabled: true }],
      ["unknown field", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef", enabled: true, tenantId: "other" }],
      ["missing enabled", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef" }],
    ])("PUT siem answers 400 for %s without a port call", async (_n, body) => {
      const { call, admin } = await start();

      expect((await call("PUT", "/api/accounts/audit/siem", body)).status).toBe(400);
      expect(admin.putSiem).not.toHaveBeenCalled();
    });

    it("GET siem returns flags only, DELETE answers 204 or 404, test reports a closed reason", async () => {
      const { call } = await start({ admin: fakeAdmin({ deleteSiem: vi.fn(async () => ({ ok: false, reason: "not_found" })), testSiem: vi.fn(async () => ({ ok: false, reason: "ssrf_blocked" })) }) });

      expect(await (await call("GET", "/api/accounts/audit/siem")).json()).toMatchObject({ config: { hasSecret: true } });
      expect((await call("DELETE", "/api/accounts/audit/siem")).status).toBe(404);
      expect(await (await call("POST", "/api/accounts/audit/siem/test")).json()).toEqual({ ok: false, reason: "ssrf_blocked" });
    });

    it("retention accepts 30..3650 or null and refuses everything else", async () => {
      const { call, admin } = await start();

      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(200);
      expect((await call("PUT", "/api/accounts/audit/retention", { days: null })).status).toBe(200);
      for (const days of [29, 3651, 1.5, "90", undefined]) expect((await call("PUT", "/api/accounts/audit/retention", { days })).status).toBe(400);
      expect(admin.putRetention).toHaveBeenCalledTimes(2);
      expect(await (await call("GET", "/api/accounts/audit/retention")).json()).toEqual({ days: 365, isDefault: true });
    });

    it("status relays the plugin's fields", async () => {
      const { call } = await start();

      expect(await (await call("GET", "/api/accounts/audit/status")).json()).toEqual({ backlog: 3, parkedRanges: 0, lastError: "timeout" });
    });

    it("rate limits the writes per tenant after the role check", async () => {
      const calls = { n: 0 };
      const auditTenant = { tryConsume: () => ++calls.n <= 1 };
      const { call } = await start({ deps: { rateLimiters: { auditTenant } } });

      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(200);
      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(429);
      expect((await call("GET", "/api/accounts/audit/events")).status).toBe(200);
    });
  });

  describe("separate rate-limit buckets", () => {
    const empty = { tryConsume: () => false };
    const open = { tryConsume: () => true };
    const READS = ["events", "status", "siem", "retention"] as const;

    it("an empty read bucket answers 429 on every read route without calling the plugin, and leaves writes and export available", async () => {
      const { call, admin } = await start({ deps: { rateLimiters: { auditReadTenant: empty, auditTenant: open, auditExportTenant: open } } });

      for (const r of READS) expect((await call("GET", `/api/accounts/audit/${r}`)).status).toBe(429);
      expect([admin.list, admin.status, admin.getSiem, admin.getRetention].map((f) => (f as unknown as { mock: { calls: unknown[] } }).mock.calls.length)).toEqual([0, 0, 0, 0]);
      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(200);
      expect((await call("GET", "/api/accounts/audit/events/export.ndjson")).status).toBe(200);
    });

    it("an empty export bucket leaves config writes, the SIEM test and reads available", async () => {
      const { call } = await start({ deps: { rateLimiters: { auditExportTenant: empty, auditTenant: open, auditReadTenant: open, auditSiemDeleteTenant: open } } });

      expect((await call("GET", "/api/accounts/audit/events/export.ndjson")).status).toBe(429);
      expect((await call("DELETE", "/api/accounts/audit/siem")).status).toBe(204);
      expect((await call("POST", "/api/accounts/audit/siem/test")).status).toBe(200);
      for (const r of READS) expect((await call("GET", `/api/accounts/audit/${r}`)).status).toBe(200);
    });

    it("an empty write bucket leaves the export and reads available", async () => {
      const { call } = await start({ deps: { rateLimiters: { auditTenant: empty, auditExportTenant: open, auditReadTenant: open, auditSiemDeleteTenant: open } } });

      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(429);
      expect((await call("POST", "/api/accounts/audit/siem/test")).status).toBe(429);
      expect((await call("GET", "/api/accounts/audit/events/export.ndjson")).status).toBe(200);
      expect((await call("GET", "/api/accounts/audit/status")).status).toBe(200);
    });

    it("DELETE siem draws only from its own bucket: an empty write bucket leaves it available", async () => {
      const { call } = await start({ deps: { rateLimiters: { auditTenant: empty, auditSiemDeleteTenant: open, auditExportTenant: open, auditReadTenant: open } } });

      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(429);
      expect((await call("POST", "/api/accounts/audit/siem/test")).status).toBe(429);
      expect((await call("DELETE", "/api/accounts/audit/siem")).status).toBe(204);
    });

    it("an empty siem-delete bucket answers 429 on DELETE siem alone and leaves the other writes available", async () => {
      const { call, admin } = await start({ deps: { rateLimiters: { auditSiemDeleteTenant: empty, auditTenant: open, auditExportTenant: open, auditReadTenant: open } } });

      expect((await call("DELETE", "/api/accounts/audit/siem")).status).toBe(429);
      expect(admin.deleteSiem).not.toHaveBeenCalled();
      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(200);
      expect((await call("POST", "/api/accounts/audit/siem/test")).status).toBe(200);
    });

    it("draws no read token for a malformed events query or a member", async () => {
      let drawn = 0;
      const auditReadTenant = { tryConsume: () => (drawn++, true) };
      const a = await start({ deps: { rateLimiters: { auditReadTenant } } });
      expect((await a.call("GET", "/api/accounts/audit/events?from=nope")).status).toBe(400);
      await close?.();
      const b = await start({ session: MEMBER, deps: { rateLimiters: { auditReadTenant } } });
      expect((await b.call("GET", "/api/accounts/audit/status")).status).toBe(403);

      expect(drawn).toBe(0);
    });
  });

  describe("rate-limit tokens and the plugin's replies", () => {
    it("draws no token for a request refused as invalid, too large or from a member, and one for the call that reaches the plugin", async () => {
      let drawn = 0;
      const auditTenant = { tryConsume: () => (drawn++, true) };
      const { call, admin } = await start({ deps: { rateLimiters: { auditTenant } } });

      expect((await call("PUT", "/api/accounts/audit/retention", { days: 5 })).status).toBe(400);
      expect((await call("PUT", "/api/accounts/audit/siem", { url: "http://insecure" })).status).toBe(400);
      expect((await call("PUT", "/api/accounts/audit/siem", { pad: "x".repeat(70_000) })).status).toBe(413);
      expect((await call("GET", "/api/accounts/audit/events/export.ndjson?from=nope")).status).toBe(400);
      expect(drawn).toBe(0);
      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(200);
      expect(drawn).toBe(1);
      expect(admin.putRetention).toHaveBeenCalledTimes(1);
    });

    it("a refused request keeps the token for the next valid one", async () => {
      const auditTenant = { tryConsume: vi.fn(() => true) };
      const { call } = await start({ deps: { rateLimiters: { auditTenant } } });

      await call("PUT", "/api/accounts/audit/retention", { days: 5 });
      await call("PUT", "/api/accounts/audit/retention", { days: 5 });

      expect(auditTenant.tryConsume).not.toHaveBeenCalled();
    });

    it("answers a testSiem reason outside the closed set, or one with free text, as 503 and never relays it", async () => {
      for (const reply of [{ ok: false, reason: "<script>alert(1)</script>" }, { ok: false, reason: undefined }, null, { ok: "yes" }]) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ testSiem: vi.fn(async () => reply) }) });

        const res = await call("POST", "/api/accounts/audit/siem/test");

        expect(res.status).toBe(503);
        expect(await res.text()).not.toContain("script");
      }
    });

    it("drops a testSiem status that is not an HTTP status", async () => {
      for (const status of [0, 99, 600, 200.5, "200", Number.NaN]) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ testSiem: vi.fn(async () => ({ ok: false, reason: "rejected", status })) }) });

        expect(await (await call("POST", "/api/accounts/audit/siem/test")).json()).toEqual({ ok: false, reason: "rejected" });
      }
    });

    it("bounds status.lastError to 64 code characters and omits one that is not a string", async () => {
      const long = `${"a".repeat(100)}`;
      const cases: Array<[unknown, unknown]> = [[long, "a".repeat(64)], ["bad <b>html</b>\nline", "bad__b_html__b__line"], [42, undefined], ["", undefined]];
      for (const [lastError, want] of cases) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ status: vi.fn(async () => ({ ok: true, status: { backlog: 1, parkedRanges: 0, lastError } })) }) });

        const body = (await (await call("GET", "/api/accounts/audit/status")).json()) as { lastError?: string };

        expect(body.lastError).toBe(want);
      }
    });

    it("relays status.lastDeliveredAt when it is a full ISO 8601 UTC instant or absent", async () => {
      for (const lastDeliveredAt of ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00Z", undefined]) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ status: vi.fn(async () => ({ ok: true, status: { backlog: 1, parkedRanges: 0, lastDeliveredAt } })) }) });

        const body = (await (await call("GET", "/api/accounts/audit/status")).json()) as { lastDeliveredAt?: unknown };

        expect(body.lastDeliveredAt).toBe(lastDeliveredAt);
      }
    });

    it.each([
      ["an object", { x: 1 }],
      ["a number", 42],
      ["a date alone", "2026-01-01"],
      ["markup", "<b>2026-01-01T00:00:00Z</b>"],
      ["a date that does not exist", "2026-02-30T00:00:00Z"],
      ["a very long text", `2026-01-01T00:00:00.${"0".repeat(5000)}Z`],
      ["null", null],
    ])("answers 503 for a status.lastDeliveredAt that is %s, before relaying anything", async (_name, lastDeliveredAt) => {
      const { call } = await start({ admin: fakeAdmin({ status: vi.fn(async () => ({ ok: true, status: { backlog: 1, parkedRanges: 0, lastDeliveredAt } })) }) });

      const res = await call("GET", "/api/accounts/audit/status");

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "audit_unavailable" });
    });

    const GOOD = { url: "https://siem.example/in", enabled: true, hasSecret: true, hasBearerToken: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" };
    const BAD_SIEM: Array<[string, unknown]> = [
      ["url that is not text", { ...GOOD, url: 7 }],
      ["url over 2048 characters", { ...GOOD, url: `https://siem.example/${"a".repeat(2030)}` }],
      ["url that is plain http", { ...GOOD, url: "http://siem.example/in" }],
      ["url that does not parse", { ...GOOD, url: "https://" }],
      ["url with a newline the URL parser would strip", { ...GOOD, url: "https://siem.example/in\nx" }],
      ["url that is not a URL", { ...GOOD, url: "<script>alert(1)</script>" }],
      ["enabled that is not a boolean", { ...GOOD, enabled: "yes" }],
      ["hasSecret that is not a boolean", { ...GOOD, hasSecret: 1 }],
      ["hasBearerToken that is not a boolean", { ...GOOD, hasBearerToken: {} }],
      ["no hasSecret", { ...GOOD, hasSecret: undefined }],
      ["createdAt that is not ISO", { ...GOOD, createdAt: "t" }],
      ["createdAt that is a date alone", { ...GOOD, createdAt: "2026-01-01" }],
      ["updatedAt that is not text", { ...GOOD, updatedAt: 1767225600000 }],
      ["updatedAt with markup", { ...GOOD, updatedAt: "<i>x</i>" }],
    ];

    it.each(BAD_SIEM)("answers 503 for a getSiem and a putSiem reply with a %s, and relays none of it", async (_name, config) => {
      const { call } = await start({ admin: fakeAdmin({ getSiem: vi.fn(async () => ({ ok: true, config })), putSiem: vi.fn(async () => ({ ok: true, config })) }) });

      const got = await call("GET", "/api/accounts/audit/siem");
      const put = await call("PUT", "/api/accounts/audit/siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef", enabled: true });

      expect([got.status, put.status]).toEqual([503, 503]);
      expect(await got.json()).toEqual({ error: "audit_unavailable" });
      expect(await put.json()).toEqual({ error: "audit_unavailable" });
    });

    it.each([["no config", undefined], ["a config that is a string", "https://siem.example/in"], ["a config that is a list", []]])("answers 503 for a getSiem and a putSiem reply with %s", async (_name, config) => {
      const { call } = await start({ admin: fakeAdmin({ getSiem: vi.fn(async () => ({ ok: true, config })), putSiem: vi.fn(async () => ({ ok: true, config })) }) });

      expect((await call("GET", "/api/accounts/audit/siem")).status).toBe(503);
      expect((await call("PUT", "/api/accounts/audit/siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef", enabled: true })).status).toBe(503);
    });

    it("relays a getSiem reply of null as config null", async () => {
      const { call } = await start({ admin: fakeAdmin({ getSiem: vi.fn(async () => ({ ok: true, config: null })) }) });

      expect(await (await call("GET", "/api/accounts/audit/siem")).json()).toEqual({ config: null });
    });

    it("answers a garbled list reply as 503 audit_unavailable, on the page route and before any export header", async () => {
      const garbled: unknown[] = [undefined, null, "oops", { ok: true }, { ok: true, events: "x" }, { ok: true, events: [null] }, { ok: true, events: [{ eventId: "e1" }] }, { ok: true, events: [], nextCursor: 5 }, { ok: true, events: [stored(1)], nextCursor: "c".repeat(513) }, { ok: true, events: [{ ...stored(1), tenantId: "tenant-2" }] }];
      for (const reply of garbled) {
        await close?.();
        close = undefined;
        const { call, events } = await start({ admin: fakeAdmin({ list: vi.fn(async () => reply) }) });

        for (const path of ["/api/accounts/audit/events", "/api/accounts/audit/events/export.ndjson"]) {
          const res = await call("GET", path);
          expect(res.status).toBe(503);
          expect(await res.json()).toEqual({ error: "audit_unavailable" });
        }
        expect(events).toHaveLength(0);
      }
    });

    it("answers a garbled reply from any other port method as 503, not 500", async () => {
      const { call } = await start({
        admin: fakeAdmin({ getSiem: vi.fn(async () => ({ ok: true })), getRetention: vi.fn(async () => undefined), putRetention: vi.fn(async () => ({ ok: true, days: "soon" })), status: vi.fn(async () => ({ ok: true, status: { backlog: "many" } })) }),
      });

      expect((await call("GET", "/api/accounts/audit/siem")).status).toBe(503);
      expect((await call("GET", "/api/accounts/audit/retention")).status).toBe(503);
      expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status).toBe(503);
      expect((await call("GET", "/api/accounts/audit/status")).status).toBe(503);
      expect(vi.mocked(console.warn).mock.calls.filter((c) => c[0] === "accounts: audit route failed").length).toBeGreaterThan(0);
    });

    it("answers 503 for a retention reply that is not null or a whole number of days from 30 to 3650", async () => {
      for (const days of [-1, 0, 29, 3651, 1.5, Number.NaN, "90", undefined]) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ getRetention: vi.fn(async () => ({ ok: true, days, isDefault: true })), putRetention: vi.fn(async () => ({ ok: true, days })) }) });
        expect((await call("GET", "/api/accounts/audit/retention")).status, `GET ${String(days)}`).toBe(503);
        expect((await call("PUT", "/api/accounts/audit/retention", { days: 90 })).status, `PUT ${String(days)}`).toBe(503);
      }
      for (const days of [30, 3650, null]) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ getRetention: vi.fn(async () => ({ ok: true, days, isDefault: false })) }) });
        expect((await call("GET", "/api/accounts/audit/retention")).status).toBe(200);
      }
    });

    it("answers 503 for a status whose counts are not whole numbers of at least 0", async () => {
      for (const [backlog, parkedRanges] of [[-1, 0], [1.5, 0], [Number.NaN, 0], [Number.POSITIVE_INFINITY, 0], [0, -2], [0, 0.5], [0, Number.NaN], [0, "1"]]) {
        await close?.();
        close = undefined;
        const { call } = await start({ admin: fakeAdmin({ status: vi.fn(async () => ({ ok: true, status: { backlog, parkedRanges } })) }) });
        const res = await call("GET", "/api/accounts/audit/status");
        expect([backlog, parkedRanges, res.status]).toEqual([backlog, parkedRanges, 503]);
      }
      await close?.();
      close = undefined;
      const { call } = await start({ admin: fakeAdmin({ status: vi.fn(async () => ({ ok: true, status: { backlog: 0, parkedRanges: 2 } })) }) });
      expect(await (await call("GET", "/api/accounts/audit/status")).json()).toEqual({ backlog: 0, parkedRanges: 2 });
    });

    it.each([
      ["a eventId that is not a UUID", { eventId: "e1" }],
      ["a timestamp that does not parse", { occurredAt: "9999-99-99T00:00:00Z" }],
      ["a recordedAt with a newline", { recordedAt: "2026-01-01T00:00:00Z\n" }],
      ["an actor that is not a UUID", { actor: { userId: "u1", role: "admin" } }],
      ["an unknown actor role", { actor: { userId: ID, role: "root" } }],
      ["five target ids", { targetIds: [ID, ID, ID, ID, ID] }],
      ["a clientIp that is not an IP", { clientIp: "<script>" }],
      ["a text detail value", { detail: { a: "x" } }],
    ])("answers %s on the page route and the export as 503 audit_unavailable, relaying nothing", async (_name, bad) => {
      const list = vi.fn(async () => ({ ok: true, events: [{ ...stored(1), ...bad }] }));
      const { call, events } = await start({ admin: fakeAdmin({ list }) });

      for (const path of ["/api/accounts/audit/events", "/api/accounts/audit/events/export.ndjson"]) {
        const res = await call("GET", path);
        expect([res.status, await res.text()]).toEqual([503, '{"error":"audit_unavailable"}']);
      }
      expect(events).toEqual([]);
    });

    it("relays an event with every optional field in bounds", async () => {
      const full = { ...stored(1), clientIp: "203.0.113.9", targetIds: [ID], detail: { a: 1 }, actor: { userId: "system", role: "system" as const } };
      const { call } = await start({ admin: fakeAdmin({ list: vi.fn(async () => ({ ok: true, events: [full] })) }) });

      const body = (await (await call("GET", "/api/accounts/audit/events")).json()) as { events: unknown[] };

      expect(body.events).toEqual([expect.objectContaining({ clientIp: "203.0.113.9", detail: { a: 1 }, actor: { userId: "system", role: "system" } })]);
    });

    it("ends the export with an error line when a later page is garbled", async () => {
      let n = 0;
      const list = vi.fn(async () => (++n === 1 ? { ok: true, events: [stored(1)], nextCursor: "1" } : { ok: true, events: [{ eventId: "bad" }] }));
      const { call } = await start({ admin: fakeAdmin({ list }) });

      const lines = (await (await call("GET", "/api/accounts/audit/events/export.ndjson")).text()).trim().split("\n");

      expect(JSON.parse(lines.at(-1)!)).toEqual({ error: "unavailable" });
    });
  });

  describe("NDJSON export", () => {
    const pages = (n: number) => {
      let served = 0;
      return vi.fn(async (input: { cursor?: string }) => {
        const page = input.cursor === undefined ? 0 : Number(input.cursor);
        served += 1;
        return { ok: true, events: [stored(page * 2 + 1), stored(page * 2 + 2)], ...(page + 1 < n ? { nextCursor: String(page + 1) } : {}), served };
      });
    };

    it("streams every page as one line per event, with attachment headers, and records audit.export once", async () => {
      const { call, events } = await start({ admin: fakeAdmin({ list: pages(3) }) });

      const res = await call("GET", "/api/accounts/audit/events/export.ndjson");
      const lines = (await res.text()).trim().split("\n");
      await vi.waitFor(() => expect(events).toHaveLength(1));
      await flush();

      expect(res.headers.get("content-type")).toBe("application/x-ndjson");
      expect(res.headers.get("content-disposition")).toContain("attachment");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(lines.map((l) => (JSON.parse(l) as { eventId: string }).eventId)).toEqual([1, 2, 3, 4, 5, 6].map(eid));
      expect(events.map((e) => e.action)).toEqual(["audit.export"]);
      expect(events[0]).toMatchObject({ outcome: "success", status: 200, tenantId: "tenant-1", actor: { userId: "u1", role: "admin" } });
    });

    const exportWith = async (headers: Record<string, string>, path = "/api/accounts/audit/events/export.ndjson") => {
      const adds: Array<Record<string, unknown>> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push(a)) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const tryConsume = vi.fn(() => true);
      const list = pages(1);
      const s = await start({ admin: fakeAdmin({ list }), deps: { meter: meter as never, rateLimiters: { auditTenant: { tryConsume } } as never } });
      const res = await fetch(`http://127.0.0.1:${s.port}${path}`, { headers: { cookie: "knowhow_session=tok", ...headers } });
      return { res, text: await res.text(), adds, tryConsume, list, events: s.events };
    };

    it("refuses an export started cross-site: 403 forbidden, counted rejected, no token drawn, no plugin call, nothing recorded", async () => {
      const { res, text, adds, tryConsume, list, events } = await exportWith({ "sec-fetch-site": "cross-site" });
      await flush();

      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toEqual({ error: "forbidden" });
      expect(adds).toEqual([{ outcome: "rejected" }]);
      expect(tryConsume).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    });

    it.each(["?from=yesterday", "?to=2026-02-30T00:00:00Z", "?cursor="])("counts rejected, draws no token and calls no plugin for the malformed query %s", async (query) => {
      const { res, adds, tryConsume, list } = await exportWith({}, `/api/accounts/audit/events/export.ndjson${query}`);
      await flush();

      expect(res.status).toBe(400);
      expect(adds).toEqual([{ outcome: "rejected" }]);
      expect(tryConsume).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it("counts aborted, not truncated, when the client leaves before the truncation line is written", async () => {
      const adds: Array<Record<string, unknown>> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push(a)) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const { port } = await start({ admin: fakeAdmin({ list: pages(5) }), exportLimits: { maxEvents: 2, maxMs: 60_000 }, deps: { meter: meter as never } });
      const { ServerResponse } = await import("node:http");
      const realWrite = ServerResponse.prototype.write;
      // The marker is the write that backs up; the socket then closes, as when a client leaves under backpressure.
      vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: InstanceType<typeof ServerResponse>, ...args: unknown[]) {
        const done = (realWrite as (...a: unknown[]) => boolean).apply(this, args);
        if (String(args[0]).includes('"truncated"')) {
          setImmediate(() => this.destroy());
          return false;
        }
        return done;
      } as never);

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } }, (r) => void r.resume());
      req.on("error", () => undefined);
      req.end();

      await vi.waitFor(() => expect(adds).toEqual([{ outcome: "aborted" }]));
    });

    it("cuts off a connected client that never drains a full socket, counting aborted instead of holding the export open", async () => {
      const adds: Array<Record<string, unknown>> = [];
      const inFlight: number[] = [];
      const durations: Array<Record<string, unknown> | undefined> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push(a)) }), createUpDownCounter: () => ({ add: (n: number) => void inFlight.push(n) }), createHistogram: () => ({ record: (_n: number, a?: Record<string, unknown>) => void durations.push(a) }) };
      const { port } = await start({ admin: fakeAdmin({ list: pages(5) }), exportLimits: { maxEvents: 1000, maxMs: 60_000, stallMs: 50 }, deps: { meter: meter as never } });
      const { ServerResponse } = await import("node:http");
      const realWrite = ServerResponse.prototype.write;
      let writes = 0;
      // The third line backs up and the client stays connected without draining: no `drain`, no `close`.
      vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: InstanceType<typeof ServerResponse>, ...args: unknown[]) {
        const done = (realWrite as (...a: unknown[]) => boolean).apply(this, args);
        return ++writes === 3 ? false : done;
      } as never);

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } }, (r) => void r.resume());
      req.on("error", () => undefined);
      req.end();

      await vi.waitFor(() => expect(adds).toEqual([{ outcome: "aborted" }]));
      // The in-flight count is released and the duration is recorded, because the headers had gone out.
      await vi.waitFor(() => expect(inFlight).toEqual([1, -1]));
      expect(durations).toEqual([{ outcome: "aborted" }]);
    });

    it("counts an export exactly once as failed_midstream, with the events written so far, when a write throws on page 3 after the headers", async () => {
      const adds: Array<[string, number, Record<string, unknown> | undefined]> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a?: Record<string, unknown>) => void adds.push([name, n, a]) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: (name: string) => ({ record: (n: number, a?: Record<string, unknown>) => void adds.push([name, n, a]) }) };
      const { port } = await start({ admin: fakeAdmin({ list: pages(5) }), deps: { meter: meter as never } });
      const { ServerResponse } = await import("node:http");
      const realWrite = ServerResponse.prototype.write;
      let writes = 0;
      // Two events a page: the fifth write is the first line of page 3.
      vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: InstanceType<typeof ServerResponse>, ...args: unknown[]) {
        if (++writes === 5) throw new Error("PLANTED-WRITE");
        return (realWrite as (...a: unknown[]) => boolean).apply(this, args);
      } as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } }, (r) => void r.resume());
      req.on("error", () => undefined);
      req.end();

      await vi.waitFor(() => expect(adds.filter(([n, v]) => n === "knowhow.accounts.audit.export" && v > 0)).toHaveLength(1));
      const named = (name: string) => adds.filter(([n, v]) => n === name && (name.endsWith("duration") || v > 0)).map(([, v, a]) => [v, a]);
      expect(named("knowhow.accounts.audit.export")).toEqual([[1, { outcome: "failed_midstream" }]]);
      expect(named("knowhow.accounts.audit.export.events")).toEqual([[4, undefined]]);
      expect(named("knowhow.accounts.audit.export.duration")).toEqual([[expect.any(Number), { outcome: "failed_midstream" }]]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PLANTED");
    });

    it("fetches the export's pages through exportList when the guard provides it, and counts their replies under exportList", async () => {
      const replies: Array<Record<string, unknown>> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.admin.reply" && n > 0 && replies.push(a)) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const exportList = vi.fn(async () => ({ ok: true, events: [stored(1)] }));
      const admin = fakeAdmin();
      const { call } = await start({ admin: Object.assign(admin, { exportList }), deps: { meter: meter as never } });

      await (await call("GET", "/api/accounts/audit/events/export.ndjson")).text();

      expect(exportList).toHaveBeenCalledTimes(1);
      expect(admin.list).not.toHaveBeenCalled();
      expect(replies).toEqual([{ method: "exportList", result: "ok" }]);
    });

    it("records no audit.export and counts failed_midstream once when writeHead throws", async () => {
      const adds: Array<Record<string, unknown>> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push(a)) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const { port, events } = await start({ admin: fakeAdmin({ list: pages(2) }), deps: { meter: meter as never } });
      const { ServerResponse } = await import("node:http");
      vi.spyOn(ServerResponse.prototype, "writeHead").mockImplementation((() => { throw new Error("PLANTED-HEAD"); }) as never);

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } }, (r) => void r.resume());
      req.on("error", () => undefined);
      req.end();

      await vi.waitFor(() => expect(adds).toEqual([{ outcome: "failed_midstream" }]));
      expect(events.map((e) => e.action)).not.toContain("audit.export");
    });

    it("keeps the one outcome it already counted when ending the response throws", async () => {
      const adds: Array<Record<string, unknown>> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push(a)) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const { port } = await start({ admin: fakeAdmin({ list: pages(1) }), deps: { meter: meter as never } });
      const { ServerResponse } = await import("node:http");
      vi.spyOn(ServerResponse.prototype, "end").mockImplementation((() => { throw new Error("end"); }) as never);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } }, (r) => void r.resume());
      req.on("error", () => undefined);
      req.end();

      await vi.waitFor(() => expect(adds).toEqual([{ outcome: "ok" }]));
      await new Promise((r) => setImmediate(r));
      expect(adds).toEqual([{ outcome: "ok" }]);
    });

    it.each(["same-origin", "same-site", "none"])("starts an export whose Sec-Fetch-Site is %s", async (value) => {
      const { res, text } = await exportWith({ "sec-fetch-site": value });

      expect(res.status).toBe(200);
      expect(text.trim().split("\n")).toHaveLength(2);
    });

    it("starts an export with no Sec-Fetch-Site header (a non-browser client)", async () => {
      expect((await exportWith({})).res.status).toBe(200);
    });

    it("answers a cross-site request from a member 403 like any member, and one with no session 401", async () => {
      const member = await start({ session: { ...ADMIN, role: "member" } });
      const anon = await start();

      const a = await fetch(`http://127.0.0.1:${member.port}/api/accounts/audit/events/export.ndjson`, { headers: { cookie: "knowhow_session=tok", "sec-fetch-site": "cross-site" } });
      const b = await fetch(`http://127.0.0.1:${anon.port}/api/accounts/audit/events/export.ndjson`, { headers: { "sec-fetch-site": "cross-site" } });

      expect([a.status, b.status]).toEqual([403, 401]);
    });

    it.each(["5000", "abc", "0", "-1"])("ignores limit=%s: the export streams normally in pages of 1000", async (limit) => {
      const { res, list } = await exportWith({}, `/api/accounts/audit/events/export.ndjson?limit=${limit}`);

      expect(res.status).toBe(200);
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ limit: 1000 }));
    });

    it("ends with a truncated line and a cursor when a cap is hit", async () => {
      const { call } = await start({ admin: fakeAdmin({ list: pages(5) }), exportLimits: { maxEvents: 4, maxMs: 60_000 } });

      const lines = (await (await call("GET", "/api/accounts/audit/events/export.ndjson")).text()).trim().split("\n");

      expect(lines).toHaveLength(5);
      expect(JSON.parse(lines[4]!)).toEqual({ truncated: true, nextCursor: "2" });
    });

    it("ends with an error line when the store fails mid-stream, but is a clean 503 when it fails first", async () => {
      let n = 0;
      const midway = vi.fn(async () => (++n === 1 ? { ok: true, events: [stored(1)], nextCursor: "1" } : { ok: false, reason: "unavailable" }));
      const a = await start({ admin: fakeAdmin({ list: midway }) });
      const lines = (await (await a.call("GET", "/api/accounts/audit/events/export.ndjson")).text()).trim().split("\n");
      expect(JSON.parse(lines.at(-1)!)).toEqual({ error: "unavailable" });
      expect(vi.mocked(console.warn).mock.calls).toContainEqual(["accounts: audit export cut short", { tenantId: expect.any(String), sent: 1 }]);
      await close?.();
      const b = await start({ admin: fakeAdmin({ list: vi.fn(async () => ({ ok: false, reason: "unavailable" })) }) });

      expect((await b.call("GET", "/api/accounts/audit/events/export.ndjson")).status).toBe(503);
      expect(b.events).toHaveLength(0);
    });

    it("stops paging when the client disconnects", async () => {
      const list = vi.fn(async (input: { cursor?: string }) => ({ ok: true, events: Array.from({ length: 1000 }, (_, i) => stored(i)), nextCursor: String(Number(input.cursor ?? 0) + 1) }));
      const { port, admin } = await start({ admin: fakeAdmin({ list }) });

      await new Promise<void>((resolve) => {
        const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } }, (res: IncomingMessage) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => undefined);
        req.end();
      });
      const settled = await quiesce(() => vi.mocked(admin.list).mock.calls.length);
      await flush();

      expect(vi.mocked(admin.list).mock.calls.length).toBe(settled);
      expect(settled).toBeLessThan(500);
    });

    it("counts aborted and records no audit.export when the client leaves during the first page read", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const list = vi.fn(async () => {
        entered();
        await gate;
        return { ok: true, events: [stored(1)], nextCursor: "1" };
      });
      const adds: Array<[number, Record<string, unknown>]> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push([n, a])) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const { port, events, server } = await start({ admin: fakeAdmin({ list }), deps: { meter: meter as never } });

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } });
      req.on("error", () => undefined);
      req.end();
      await reading;
      req.destroy();
      await vi.waitFor(() => expect(req.destroyed).toBe(true));
      // The server notices the close asynchronously; let it, then let the store answer.
      await vi.waitFor(async () => expect(await connectionsOpen(server.server)).toBe(0));
      await flush();
      release();
      await vi.waitFor(() => expect(adds).toEqual([[1, { outcome: "aborted" }]]));

      expect(list).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(0);
    });
    it("counts aborted, not ok, when the client leaves during the last list call of an export", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let calls = 0;
      const list = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return { ok: true, events: [stored(1)], nextCursor: "1" };
        entered();
        await gate;
        return { ok: true, events: [] };
      });
      const adds: Array<[number, Record<string, unknown>]> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push([n, a])) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const { port, server } = await start({ admin: fakeAdmin({ list }), deps: { meter: meter as never } });

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } });
      req.on("error", () => undefined);
      req.end();
      await reading;
      req.destroy();
      await vi.waitFor(async () => expect(await connectionsOpen(server.server)).toBe(0));
      await flush();
      release();
      await vi.waitFor(() => expect(adds).toEqual([[1, { outcome: "aborted" }]]));
    });
    it("counts aborted, draws no token and calls no plugin when the client leaves during the session lookup", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const looking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resolveSession = {
        execute: vi.fn(async () => {
          entered();
          await gate;
          return ADMIN;
        }),
      };
      const adds: Array<[number, Record<string, unknown>]> = [];
      const meter = { createCounter: (name: string) => ({ add: (n: number, a: Record<string, unknown>) => void (name === "knowhow.accounts.audit.export" && n > 0 && adds.push([n, a])) }), createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) };
      const { port, admin, server } = await start({ deps: { resolveSession: resolveSession as never, meter: meter as never } });

      const req = request({ port, path: "/api/accounts/audit/events/export.ndjson", headers: { cookie: "knowhow_session=tok" } });
      req.on("error", () => undefined);
      req.end();
      await looking;
      req.destroy();
      await vi.waitFor(async () => expect(await connectionsOpen(server.server)).toBe(0));
      await flush();
      release();
      await vi.waitFor(() => expect(adds).toEqual([[1, { outcome: "aborted" }]]));

      expect(admin.list).not.toHaveBeenCalled();
    });
  });

  describe("sign-ins that set a session cookie", () => {
    const REGISTER = { companyKey: "acme", companyName: "Acme", adminEmail: "admin@acme.test", adminPassword: "pw" };
    const post = (port: number, path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { cookie: "knowhow_csrf=csrf-1", "x-csrf-token": "csrf-1", "content-type": "application/json" }, body: JSON.stringify(body) });

    it("records registration as one auth.login (201, role admin, the new tenant), and a refused one as nothing", async () => {
      const registerAccount = { execute: vi.fn(async () => ({ userId: "u9", tenantId: "tenant-9" })) };
      const login = { execute: vi.fn(async () => ({ ok: true, token: "t9", session: {} })) };
      const a = await start({ deps: { registerAccount: registerAccount as never, login: login as never } });

      expect((await post(a.port, "/api/accounts/register", REGISTER)).status).toBe(201);
      await vi.waitFor(() => expect(a.events).toHaveLength(1));
      await flush();

      expect(a.events).toHaveLength(1);
      expect(a.events[0]).toMatchObject({ action: "auth.login", status: 201, outcome: "success", tenantId: "tenant-9", actor: { userId: "u9", role: "admin" } });
      await close?.();
      const refused = await start({ deps: { registerAccount: { execute: vi.fn(async () => { throw new InstallClaimedError(); }) } as never } });

      expect((await post(refused.port, "/api/accounts/register", REGISTER)).status).toBe(409);
      await flush();
      expect(refused.events).toEqual([]);
    });

    it("records an accepted invitation as one auth.login (200, the member's role), and a refused one as nothing", async () => {
      const accept = { execute: vi.fn(async () => ({ ok: true, token: "t9", session: {} })) };
      const a = await start({ deps: { acceptInvitation: accept as never, resolveSession: { execute: vi.fn(async (i: { token: string }) => (i.token === "t9" ? { ok: true, userId: "u9", tenantId: "tenant-9", role: "member" } : { ok: false })) } as never } });

      expect((await post(a.port, "/api/accounts/invitations/accept", { token: "x", password: "pw" })).status).toBe(200);
      await vi.waitFor(() => expect(a.events).toHaveLength(1));
      await flush();

      expect(a.events).toHaveLength(1);
      expect(a.events[0]).toMatchObject({ action: "auth.login", status: 200, tenantId: "tenant-9", actor: { userId: "u9", role: "member" } });
      await close?.();
      const refused = await start({ deps: { acceptInvitation: { execute: vi.fn(async () => ({ ok: false, reason: "invalid_or_expired_token" })) } as never } });

      expect((await post(refused.port, "/api/accounts/invitations/accept", { token: "x", password: "pw" })).status).toBe(401);
      await flush();
      expect(refused.events).toEqual([]);
    });

    it("records nothing for a password reset, which sets no session cookie", async () => {
      const a = await start({ deps: { resetPassword: { execute: vi.fn(async () => undefined) } as never } });

      const res = await post(a.port, "/api/accounts/password-reset/confirm", { token: "x", newPassword: "correct-horse-battery" });
      await flush();

      expect(res.headers.get("set-cookie")).toBeNull();
      expect(a.events).toEqual([]);
    });
  });

  describe("edge capture", () => {
    it("emits exactly one event for an authenticated mutating request, with a normalised action and no secrets", async () => {
      const { call, events } = await start({ deps: { revokeAccountApiKey: { execute: vi.fn(async () => undefined) } as never } });

      const res = await call("DELETE", `/api/accounts/api-keys/${ID}?secret=QUERY-SECRET`, { password: "BODY-SECRET" });
      expect(res.status).toBe(204);
      await flush();

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ schemaVersion: 1, tenantId: "tenant-1", actor: { userId: "u1", role: "admin" }, action: "DELETE /api/accounts/api-keys/:id", outcome: "success", status: 204, targetIds: [ID] });
      const text = JSON.stringify(events);
      for (const secret of ["QUERY-SECRET", "BODY-SECRET", "s-SECRET", "knowhow_session", "tok"]) expect(text).not.toContain(secret);
    });

    it("records a refused request as denied and a request with no session as nothing", async () => {
      const a = await start({ session: MEMBER });
      await a.call("PUT", "/api/accounts/audit/retention", { days: 90 });
      await flush();
      expect(a.events).toHaveLength(1);
      expect(a.events[0]).toMatchObject({ action: "PUT /api/accounts/audit/retention", outcome: "denied", status: 403, actor: { role: "member" } });
      await close?.();
      const b = await start();

      await b.call("DELETE", `/api/accounts/api-keys/${ID}`, undefined, null);
      await b.call("POST", "/api/accounts/audit/siem/test", undefined, "knowhow_session=bad");
      await flush();

      expect(b.events).toHaveLength(0);
    });

    it("records nothing for a GET (other than the export)", async () => {
      const { call, events } = await start();

      await call("GET", "/api/accounts/session");
      await call("GET", "/api/accounts/audit/events");
      await flush();

      expect(events).toHaveLength(0);
    });

    it("records one failed event with status 0 when the client aborts before any response", async () => {
      let release!: () => void;
      const hang = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const reached = new Promise<void>((r) => (entered = r));
      const { port, events, server } = await start({ deps: { revokeAccountApiKey: { execute: vi.fn(() => { entered(); return hang; }) } as never } });

      const req = request({ port, method: "DELETE", path: `/api/accounts/api-keys/${ID}`, headers: { cookie: "knowhow_session=tok" } });
      req.on("error", () => undefined);
      req.end();
      await reached;
      req.destroy();
      await vi.waitFor(async () => expect(await connectionsOpen(server.server)).toBe(0));
      await flush();
      release();
      await vi.waitFor(() => expect(events).toHaveLength(1));
      await flush();

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: "DELETE /api/accounts/api-keys/:id", outcome: "failed", status: 0 });
    });

    it("emits one auth.logout event instead of the generic route event", async () => {
      const { call, events } = await start({ deps: { logout: { execute: vi.fn(async () => undefined) } as never } });

      expect((await call("POST", "/api/accounts/logout")).status).toBe(204);
      await flush();

      expect(events.map((e) => e.action)).toEqual(["auth.logout"]);
    });

    it("emits one event, not two, when the client leaves before the logout answer is written", async () => {
      let release!: () => void;
      const hang = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const reached = new Promise<void>((r) => (entered = r));
      const { port, events, server } = await start({ deps: { logout: { execute: vi.fn(() => { entered(); return hang; }) } as never } });

      const req = request({ port, method: "POST", path: "/api/accounts/logout", headers: { cookie: "knowhow_session=tok" } });
      req.on("error", () => undefined);
      req.end();
      await reached;
      req.destroy();
      await vi.waitFor(async () => expect(await connectionsOpen(server.server)).toBe(0));
      await flush();
      release();
      await vi.waitFor(() => expect(events).toHaveLength(1));
      await flush();

      expect(events).toHaveLength(1);
    });

    it("a throwing emitter changes no response", async () => {
      const { call } = await start({ emit: () => { throw new Error("boom"); }, deps: { revokeAccountApiKey: { execute: vi.fn(async () => undefined) } as never } });

      const res = await call("DELETE", `/api/accounts/api-keys/${ID}`);

      expect(res.status).toBe(204);
    });
  });

  describe("regression pins", () => {
    const activity = { counters: 1 };
    const getActivity = { execute: vi.fn(async () => activity) } as never;

    it("GET /activity answers the same status and body with and without a plugin", async () => {
      const without = await start({ audit: false, deps: { getActivity } });
      const a = await without.call("GET", "/api/accounts/activity");
      const aBody = await a.text();
      await close?.();
      const withPlugin = await start({ deps: { getActivity } });

      const b = await withPlugin.call("GET", "/api/accounts/activity");

      expect([b.status, await b.text()]).toEqual([a.status, aBody]);
    });

    it("an emitter whose plugin never settles does not delay the response", async () => {
      const emitter = new PluginAuditEmitter({ sink: { record: () => new Promise(() => undefined) }, warn: () => undefined });
      const hung = await start({ emit: (e) => emitter.emit(e), deps: { revokeAccountApiKey: { execute: vi.fn(async () => undefined) } as never } });

      const startedAt = Date.now();
      const res = await hung.call("DELETE", `/api/accounts/api-keys/${ID}`);

      expect(res.status).toBe(204);
      expect(Date.now() - startedAt).toBeLessThan(1000);
    });
  });
});
