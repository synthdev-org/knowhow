// The audit host metrics (docs/tenant-guides/audit-export.md "Metrics"): what the host counts about the plugin's replies, exports and lost events.
import type { AddressInfo } from "node:net";
import type { AuditAdminPort, StoredAuditEvent } from "@knowhow/tier1-ports";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { buildDeps } from "./http-test-support.js";

const ADMIN = { ok: true as const, userId: "u1", tenantId: "tenant-1", role: "admin" as const, sessionId: "s1" };
const stored = (n: number, tenantId = "tenant-1"): StoredAuditEvent => ({
  schemaVersion: 1, eventId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01.000Z", tenantId,
  actor: { userId: "3f2a9c1e-8b7d-4e5f-9a10-1234567890ab", role: "admin" }, action: "POST /x", outcome: "success", status: 200, targetIds: [],
});
const siem = { url: "https://siem.example/in", enabled: true, hasSecret: true, hasBearerToken: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" };

function meterOf() {
  const adds: Array<[string, number, Record<string, string> | undefined]> = [];
  const records: Array<[string, number, Record<string, string> | undefined]> = [];
  const meter = {
    createUpDownCounter: (name: string) => ({ add: (n: number, a?: Record<string, string>) => void adds.push([name, n, a]) }),
    createCounter: (name: string) => ({ add: (n: number, a?: Record<string, string>) => void adds.push([name, n, a]) }),
    createHistogram: (name: string) => ({ record: (n: number, a?: Record<string, string>) => void records.push([name, n, a]) }),
  };
  const sum = (name: string) => {
    const out: Record<string, number> = {};
    for (const [n, v, a] of adds) if (n === name) out[JSON.stringify(a ?? {})] = (out[JSON.stringify(a ?? {})] ?? 0) + v;
    return out;
  };
  return { meter, adds, records, sum };
}

describe("audit host metrics", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.restoreAllMocks();
  });

  async function start(over: Partial<Record<keyof AuditAdminPort, unknown>> = {}, deps: Partial<AccountsServerDeps> & { session?: unknown } = {}, audit: Record<string, unknown> = {}) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const m = meterOf();
    const { session, ...rest } = deps;
    const admin = {
      list: async () => ({ ok: true, events: [stored(1), stored(2)] }),
      getSiem: async () => ({ ok: true, config: siem }),
      putSiem: async () => ({ ok: true, config: siem }),
      deleteSiem: async () => ({ ok: true }),
      testSiem: async () => ({ ok: true, status: 204 }),
      getRetention: async () => ({ ok: true, days: 365, isDefault: true }),
      putRetention: async () => ({ ok: true, days: 90 }),
      status: async () => ({ ok: true, status: { backlog: 3, parkedRanges: 0 } }),
      ...over,
    } as unknown as AuditAdminPort;
    const server = createAccountsServer(
      buildDeps({
        resolveSession: { execute: async (i: { token: string }) => (i.token === "tok" ? (session ?? ADMIN) : { ok: false }) } as never,
        audit: { emitter: { emit: () => undefined }, admin, ...audit } as never,
        meter: m.meter as never,
        ...rest,
      }),
    );
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    close = server.close;
    const port = (server.server.address() as AddressInfo).port;
    const call = (method: string, path: string, body?: unknown, cookie: string | null = "knowhow_session=tok") =>
      fetch(`http://127.0.0.1:${port}/api/accounts/audit/${path}`, { method, headers: { ...(cookie && { cookie }), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { call, m, warn, info };
  }

  const reply = (m: ReturnType<typeof meterOf>) => Object.fromEntries(Object.entries(m.sum("knowhow.accounts.audit.admin.reply")).filter(([, v]) => v > 0));

  it("seeds every closed series of the reply and export counters at 0", async () => {
    const { m } = await start();

    expect(Object.keys(m.sum("knowhow.accounts.audit.admin.reply"))).toHaveLength(9 * 5);
    expect(Object.keys(m.sum("knowhow.accounts.audit.export"))).toHaveLength(8);
    expect(Object.values(m.sum("knowhow.accounts.audit.admin.reply")).every((v) => v === 0)).toBe(true);
  });

  const cases: Array<[string, string, string, unknown, Record<string, unknown>, string]> = [
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [stored(1)] }) }, "ok"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: false, reason: "invalid_cursor" }) }, "ok"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: false, reason: "unavailable" }) }, "plugin_unavailable"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: "x" }) }, "malformed"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [null] }) }, "malformed"],
    ["list", "GET", "events", undefined, { list: async () => null }, "malformed"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [stored(1, "other")] }) }, "foreign_tenant"],
    ["getSiem", "GET", "siem", undefined, { getSiem: async () => ({ ok: false, reason: "unavailable" }) }, "plugin_unavailable"],
    ["getSiem", "GET", "siem", undefined, { getSiem: async () => ({ ok: true }) }, "malformed"],
    ["putSiem", "PUT", "siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef0123456789abcdef", enabled: true }, { putSiem: async () => ({ ok: false, reason: "invalid" }) }, "ok"],
    ["putSiem", "PUT", "siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef0123456789abcdef", enabled: true }, { putSiem: async () => ({ ok: false, reason: "unavailable" }) }, "plugin_unavailable"],
    ["deleteSiem", "DELETE", "siem", undefined, { deleteSiem: async () => ({ ok: false, reason: "not_found" }) }, "ok"],
    ["deleteSiem", "DELETE", "siem", undefined, { deleteSiem: async () => ({ ok: false, reason: "unavailable" }) }, "plugin_unavailable"],
    ["testSiem", "POST", "siem/test", undefined, { testSiem: async () => ({ ok: false, reason: "unreachable" }) }, "ok"],
    ["testSiem", "POST", "siem/test", undefined, { testSiem: async () => ({ ok: false, reason: "unavailable" }) }, "plugin_unavailable"],
    ["testSiem", "POST", "siem/test", undefined, { testSiem: async () => ({ ok: false, reason: "made-up" }) }, "malformed"],
    ["testSiem", "POST", "siem/test", undefined, { testSiem: async () => null }, "malformed"],
    ["getRetention", "GET", "retention", undefined, { getRetention: async () => ({ ok: true, days: 7, isDefault: true }) }, "out_of_bounds"],
    ["getRetention", "GET", "retention", undefined, { getRetention: async () => ({ ok: true, days: 365, isDefault: "yes" }) }, "out_of_bounds"],
    ["getRetention", "GET", "retention", undefined, { getRetention: async () => ({ ok: false, reason: "unavailable" }) }, "plugin_unavailable"],
    ["putRetention", "PUT", "retention", { days: 90 }, { putRetention: async () => ({ ok: true, days: 5 }) }, "out_of_bounds"],
    ["putRetention", "PUT", "retention", { days: 90 }, { putRetention: async () => ({ ok: false, reason: "invalid" }) }, "ok"],
    ["status", "GET", "status", undefined, { status: async () => ({ ok: true, status: { backlog: -1, parkedRanges: 0 } }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [], nextCursor: "c" }) }, "malformed"],
    ["list", "GET", "events?cursor=c", undefined, { list: async () => ({ ok: true, events: [stored(1)], nextCursor: "c" }) }, "malformed"],
    ["list", "GET", "events?limit=1", undefined, { list: async () => ({ ok: true, events: [stored(1), stored(2)] }) }, "malformed"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), action: "POST /x\n{\"forged\":1}" }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), action: "A".repeat(129) }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), action: "" }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), outcome: "weird" }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), status: 600 }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), status: -1 }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), status: 200.5 }] }) }, "out_of_bounds"],
    ["list", "GET", "events", undefined, { list: async () => ({ ok: true, events: [{ ...stored(1), action: "audit.export" }, { ...stored(2), action: "integrations.github_app.setup_callback", status: 0 }] }) }, "ok"],
    ["status", "GET", "status", undefined, { status: async () => ({ ok: true }) }, "malformed"],
    ["getSiem", "GET", "siem", undefined, { getSiem: async () => ({ ok: true }) }, "malformed"],
    ["getSiem", "GET", "siem", undefined, { getSiem: async () => ({ ok: true, config: null }) }, "ok"],
    ["getSiem", "GET", "siem", undefined, { getSiem: async () => ({ ok: true, config: { ...siem, url: "http://siem.example/in" } }) }, "out_of_bounds"],
    ["getSiem", "GET", "siem", undefined, { getSiem: async () => ({ ok: true, config: { ...siem, createdAt: "t" } }) }, "out_of_bounds"],
    ["putSiem", "PUT", "siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef", enabled: true }, { putSiem: async () => ({ ok: true }) }, "malformed"],
    ["putSiem", "PUT", "siem", { url: "https://siem.example/in", hmacSecret: "0123456789abcdef", enabled: true }, { putSiem: async () => ({ ok: true, config: { ...siem, hasSecret: "yes" } }) }, "out_of_bounds"],
    ["status", "GET", "status", undefined, { status: async () => ({ ok: true, status: { backlog: 1, parkedRanges: 0, lastDeliveredAt: "yesterday" } }) }, "out_of_bounds"],
    ["status", "GET", "status", undefined, { status: async () => ({ ok: true, status: { backlog: 1, parkedRanges: 0 } }) }, "ok"],
  ];
  it.each(cases)("counts a %s reply once, as the host judged it (%#)", async (method, verb, path, body, over, result) => {
    const { call, m } = await start(over);

    await (await call(verb, path, body)).arrayBuffer();

    expect(reply(m)).toEqual({ [JSON.stringify({ method, result })]: 1 });
  });

  it("counts a port call that throws past the guard once, as malformed", async () => {
    const { call, m } = await start({ status: async () => { throw new Error("boom"); } });
    // The guard lives in the composition root and turns a throw into plugin_unavailable; a bare port that throws reaches the dispatcher's catch.
    const res = await call("GET", "status");

    expect(res.status).toBe(503);
    expect(reply(m)).toEqual({ [JSON.stringify({ method: "status", result: "malformed" })]: 1 });
  });

  it("counts no reply when the session lookup itself breaks, since no plugin was asked", async () => {
    const { call, m } = await start({}, { resolveSession: { execute: async () => { throw new Error("db down"); } } as never });

    expect((await call("GET", "status")).status).toBe(503);

    expect(reply(m)).toEqual({});
  });

  it("counts nothing for a refused request and logs the denial once, with the role and no tenant", async () => {
    const { call, m, info } = await start({}, { session: { ...ADMIN, role: "member" } });

    expect((await call("GET", "status")).status).toBe(403);
    expect((await call("GET", "status", undefined, null)).status).toBe(401);

    expect(reply(m)).toEqual({});
    expect(info.mock.calls.map((c) => c[1])).toEqual([
      { route: "audit", method: "GET", status: 403, role: "member" },
      { route: "audit", method: "GET", status: 401 },
    ]);
  });

  it("counts a rate-limited read on the audit_read route and never calls the plugin", async () => {
    const status = vi.fn(async () => ({ ok: true, status: { backlog: 0, parkedRanges: 0 } }));
    const { call, m } = await start({ status }, { rateLimiters: { auditReadTenant: { tryConsume: () => false } } as never });

    expect((await call("GET", "status")).status).toBe(429);

    expect(status).not.toHaveBeenCalled();
    expect(m.sum("knowhow.accounts.rate_limit.rejections")).toEqual({ '{"route":"audit_read"}': 1 });
  });

  describe("export", () => {
    const outcomes = (m: ReturnType<typeof meterOf>) => Object.fromEntries(Object.entries(m.sum("knowhow.accounts.audit.export")).filter(([, v]) => v > 0));
    const one = (outcome: string) => ({ [JSON.stringify({ outcome })]: 1 });

    it("counts ok, the events written and a duration", async () => {
      const { call, m } = await start();

      await (await call("GET", "events/export.ndjson")).text();

      expect(outcomes(m)).toEqual(one("ok"));
      expect(m.sum("knowhow.accounts.audit.export.events")).toEqual({ "{}": 2 });
      expect(m.records.map(([n, , a]) => [n, a])).toEqual([["knowhow.accounts.audit.export.duration", { outcome: "ok" }]]);
    });

    it("splits truncation by the limit that was hit", async () => {
      const paged = { list: async () => ({ ok: true, events: [stored(1)], nextCursor: "c" }) };
      const byEvents = await start(paged, {}, { exportLimits: { maxEvents: 1, maxMs: 1e9 } });
      await (await byEvents.call("GET", "events/export.ndjson")).text();
      expect(outcomes(byEvents.m)).toEqual(one("truncated_events"));
      await close?.();

      let t = 0;
      const byTime = await start(paged, { now: () => (t += 1000) }, { exportLimits: { maxEvents: 1e9, maxMs: 1 } });
      await (await byTime.call("GET", "events/export.ndjson")).text();
      expect(outcomes(byTime.m)).toEqual(one("truncated_time"));
    });

    it("splits failure into the first page and the middle of the stream, and a made-up cursor is rejected", async () => {
      const first = await start({ list: async () => ({ ok: false, reason: "unavailable" }) });
      expect((await first.call("GET", "events/export.ndjson")).status).toBe(503);
      expect(outcomes(first.m)).toEqual(one("failed_first_page"));
      await close?.();

      let n = 0;
      const mid = await start({ list: async () => (++n === 1 ? { ok: true, events: [stored(1)], nextCursor: "c" } : { ok: false, reason: "unavailable" }) });
      await (await mid.call("GET", "events/export.ndjson")).text();
      expect(outcomes(mid.m)).toEqual(one("failed_midstream"));
      await close?.();

      // A plugin that repeats a cursor, or sends an empty page that promises more, cannot make the export loop: first page is a 503, a later page ends the stream.
      for (const stuck of [{ ok: true, events: [], nextCursor: "c" }, { ok: true, events: [stored(1)], nextCursor: "c" }]) {
        const loop = await start({ list: async () => stuck });
        const res = await loop.call("GET", "events/export.ndjson?cursor=c");
        expect(res.status).toBe(503);
        expect(outcomes(loop.m)).toEqual(one("failed_first_page"));
        await close?.();
      }
      let k = 0;
      const stuckMid = await start({ list: async () => (++k === 1 ? { ok: true, events: [stored(1)], nextCursor: "c" } : { ok: true, events: [stored(2)], nextCursor: "c" }) });
      const lines = (await (await stuckMid.call("GET", "events/export.ndjson")).text()).trim().split("\n");
      expect(JSON.parse(lines.at(-1)!)).toEqual({ error: "unavailable" });
      expect(k).toBe(2);
      expect(outcomes(stuckMid.m)).toEqual(one("failed_midstream"));
      await close?.();

      const bad = await start({ list: async () => ({ ok: false, reason: "invalid_cursor" }) });
      expect((await bad.call("GET", "events/export.ndjson?cursor=zzz")).status).toBe(400);
      expect(outcomes(bad.m)).toEqual(one("rejected"));
    });

    it("counts a rate-limited export", async () => {
      const { call, m } = await start({}, { rateLimiters: { auditExportTenant: { tryConsume: () => false } } as never });

      expect((await call("GET", "events/export.ndjson")).status).toBe(429);

      expect(outcomes(m)).toEqual(one("rate_limited"));
      expect(m.sum("knowhow.accounts.rate_limit.rejections")).toEqual({ '{"route":"audit_export"}': 1 });
    });

    it("records the duration only for exports whose stream started, and keeps the counter for every outcome", async () => {
      const refused = await start({}, { rateLimiters: { auditExportTenant: { tryConsume: () => false } } as never });
      await refused.call("GET", "events/export.ndjson");
      await refused.call("GET", "events/export.ndjson?cursor=" + "x".repeat(600));
      expect(refused.m.records.filter(([n]) => n === "knowhow.accounts.audit.export.duration")).toEqual([]);
      expect(outcomes(refused.m)).toEqual({ '{"outcome":"rate_limited"}': 1, '{"outcome":"rejected"}': 1 });
      await close?.();

      const failedFirst = await start({ list: async () => ({ ok: false, reason: "unavailable" }) });
      await failedFirst.call("GET", "events/export.ndjson");
      expect(failedFirst.m.records).toEqual([]);
      await close?.();

      const ok = await start();
      await (await ok.call("GET", "events/export.ndjson")).text();
      await vi.waitFor(() => expect(ok.m.records).toEqual([["knowhow.accounts.audit.export.duration", expect.any(Number), { outcome: "ok" }]]));
    });

    it("counts an export in flight from the admin check until it ends, whatever the outcome", async () => {
      const inFlight = (m: ReturnType<typeof meterOf>) => m.adds.filter(([n]) => n === "knowhow.accounts.audit.export.in_flight").map(([, v]) => v);
      const ok = await start();
      await (await ok.call("GET", "events/export.ndjson")).text();
      await vi.waitFor(() => expect(inFlight(ok.m)).toEqual([1, -1]));
      await close?.();

      const broken = await start({ list: async () => ({ ok: false, reason: "unavailable" }) });
      expect((await broken.call("GET", "events/export.ndjson")).status).toBe(503);
      await vi.waitFor(() => expect(inFlight(broken.m)).toEqual([1, -1]));
      await close?.();

      const member = await start({}, { session: { ...ADMIN, role: "member" } });
      expect((await member.call("GET", "events/export.ndjson")).status).toBe(403);
      expect(inFlight(member.m)).toEqual([]);
    });

    it("seeds the export events counter at 0", async () => {
      const { m } = await start();

      expect(m.sum("knowhow.accounts.audit.export.events")).toEqual({ "{}": 0 });
    });

    it("counts a rate-limited DELETE siem on the audit_siem_delete route", async () => {
      const { call, m } = await start({}, { rateLimiters: { auditSiemDeleteTenant: { tryConsume: () => false } } as never });

      expect((await call("DELETE", "siem")).status).toBe(429);

      expect(m.sum("knowhow.accounts.rate_limit.rejections")).toEqual({ '{"route":"audit_siem_delete"}': 1 });
    });

    it("counts a rate-limited config write on the audit route", async () => {
      const { call, m } = await start({}, { rateLimiters: { auditTenant: { tryConsume: () => false } } as never });

      expect((await call("PUT", "retention", { days: 90 })).status).toBe(429);

      expect(m.sum("knowhow.accounts.rate_limit.rejections")).toEqual({ '{"route":"audit"}': 1 });
    });
  });
});
