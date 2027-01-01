import type { AuditAdminPort } from "@knowhow/tier1-ports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIT_ADMIN_BUDGET_MS, AUDIT_ADMIN_MAX_IN_FLIGHT, AUDIT_EXPORT_LIST_MAX_IN_FLIGHT, AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT, AUDIT_ADMIN_RECLAIM_MS, guardAuditAdmin } from "./audit-admin-guard.js";
import { AUDIT_WARN_WINDOW_MS } from "./warn-window.js";

const spread = (i: number): string => `t${i >> 1}`; // two calls per tenant, under the per-tenant sub-cap
const UNAVAILABLE = { ok: false, reason: "unavailable" };
const port = (over: Partial<Record<keyof AuditAdminPort, unknown>>): AuditAdminPort => ({ ...over }) as unknown as AuditAdminPort;

describe("guardAuditAdmin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("passes a real answer and its arguments through", async () => {
    const status = vi.fn(() => Promise.resolve({ ok: true, status: { backlog: 1, parkedRanges: 0 } }));

    expect(await guardAuditAdmin(port({ status })).status("t1")).toEqual({ ok: true, status: { backlog: 1, parkedRanges: 0 } });
    expect(status).toHaveBeenCalledWith("t1");
  });

  it("answers unavailable for a rejection and a synchronous throw", async () => {
    const guarded = guardAuditAdmin(port({ status: () => Promise.reject(new Error("x")), getSiem: () => { throw new Error("y"); } }));

    expect(await guarded.status("t")).toEqual(UNAVAILABLE);
    expect(await guarded.getSiem("t")).toEqual(UNAVAILABLE);
  });

  it("answers unavailable when the call hangs past the budget", async () => {
    const guarded = guardAuditAdmin(port({ status: () => new Promise(() => undefined) }), { timeoutMs: 100 });

    const answer = guarded.status("t");
    await vi.advanceTimersByTimeAsync(100);

    expect(await answer).toEqual(UNAVAILABLE);
  });

  it("counts a plugin that itself rejects Error('timeout') as failed, and only a budget overrun as timeout", async () => {
    const adds: unknown[] = [];
    const guarded = guardAuditAdmin(
      port({ status: () => Promise.reject(new Error("timeout")), getSiem: () => new Promise(() => undefined) }),
      { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } },
    );

    expect(await guarded.status("t")).toEqual(UNAVAILABLE);
    const hung = guarded.getSiem("t");
    await vi.advanceTimersByTimeAsync(100);
    await hung;

    expect(adds).toEqual([{ method: "status", outcome: "failed" }, { method: "getSiem", outcome: "timeout" }]);
  });

  it("does not keep the process alive on its timer", async () => {
    const unref = vi.spyOn(globalThis, "setTimeout");
    await guardAuditAdmin(port({ status: () => Promise.resolve({ ok: true }) })).status("t");

    expect(unref).toHaveBeenCalled();
    const timer = unref.mock.results[0]!.value as { hasRef?: () => boolean };
    expect(timer.hasRef?.()).toBe(false);
  });

  it("counts each failure with a closed method and outcome label and names the tenant, never the error message", async () => {
    const adds: unknown[] = [];
    const warn = vi.spyOn(console, "warn");
    const guarded = guardAuditAdmin(
      port({ status: () => Promise.reject(new Error("secret-token-xyz")), putRetention: () => new Promise(() => undefined) }),
      { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } },
    );

    await guarded.status("t-7");
    const hung = guarded.putRetention({ tenantId: "t-8", days: 5 });
    await vi.advanceTimersByTimeAsync(100);
    await hung;

    expect(adds).toEqual([{ method: "status", outcome: "failed" }, { method: "putRetention", outcome: "timeout" }]);
    expect(warn.mock.calls.map((c) => c[1])).toEqual([
      { method: "status", tenantId: "t-7", outcome: "failed", error: "Error", suppressed: 0 },
      { method: "putRetention", tenantId: "t-8", outcome: "timeout", error: "Error", suppressed: 0 },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token-xyz");
  });

  it("still answers unavailable when the counter throws", async () => {
    const guarded = guardAuditAdmin(port({ status: () => Promise.reject(new Error("x")) }), { counter: { add: () => { throw new Error("meter"); } } });

    expect(await guarded.status("t")).toEqual(UNAVAILABLE);
  });

  it("seeds every method and outcome at 0", () => {
    const seeded: Array<[number, unknown]> = [];
    guardAuditAdmin(port({}), { counter: { add: (n, a) => void seeded.push([n, a]) } });

    expect(seeded).toHaveLength(36);
    expect(seeded.every(([n]) => n === 0)).toBe(true);
    expect(new Set(seeded.map(([, a]) => JSON.stringify(a))).size).toBe(36);
  });

  it("logs a failed or timed-out call once per method and outcome per minute, with the count held back, and still counts every one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const adds: unknown[] = [];
    const guarded = guardAuditAdmin(port({ status: () => Promise.reject(new Error("x")), getSiem: () => new Promise(() => undefined) }), { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
    const lines = (): unknown[] => warn.mock.calls.map((c) => c[1]).filter((l) => (l as { outcome: string }).outcome !== "reclaimed");

    for (let i = 0; i < 3; i++) await guarded.status("t");
    const hung = Array.from({ length: 2 }, () => guarded.getSiem("t"));
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(hung);

    expect(adds).toHaveLength(5);
    expect(lines()).toEqual([
      { method: "status", tenantId: "t", outcome: "failed", error: "Error", suppressed: 0 },
      { method: "getSiem", tenantId: "t", outcome: "timeout", error: "Error", suppressed: 0 },
    ]);

    warn.mockClear();
    await vi.advanceTimersByTimeAsync(AUDIT_WARN_WINDOW_MS);
    await guarded.status("t");

    expect(lines()).toEqual([{ method: "status", tenantId: "t", outcome: "failed", error: "Error", suppressed: 2 }]);
  });

  describe("exportList: the export's page fetches have their own allowance", () => {
    const hangingList = () => vi.fn(() => new Promise(() => undefined));

    it("is not refused while the tenant has its per-tenant limit of ordinary reads in flight, and calls the plugin's list", async () => {
      const list = hangingList();
      const guarded = guardAuditAdmin(port({ list }), { timeoutMs: 100 });
      const reads = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT }, () => guarded.list({ tenantId: "t", limit: 1 }));
      await vi.advanceTimersByTimeAsync(0);

      const page = guarded.exportList({ tenantId: "t", limit: 1000 });
      await vi.advanceTimersByTimeAsync(0);

      expect(list).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT + 1);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([...reads, page]);
    });

    it("does not block ordinary reads when the export allowance is saturated", async () => {
      const list = vi.fn((a: { limit: number }) => (a.limit === 1000 ? new Promise(() => undefined) : Promise.resolve({ ok: true, events: [] })));
      const guarded = guardAuditAdmin(port({ list }), { timeoutMs: 100 });
      const pages = Array.from({ length: AUDIT_EXPORT_LIST_MAX_IN_FLIGHT }, (_, i) => guarded.exportList({ tenantId: `t${i}`, limit: 1000 }));
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.exportList({ tenantId: "other", limit: 1000 })).toEqual(UNAVAILABLE);
      expect(await guarded.list({ tenantId: "t0", limit: 1 })).toEqual({ ok: true, events: [] });
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(pages);
    });

    it("refuses a second concurrent page fetch of one tenant, counted saturated under exportList and not under list", async () => {
      const adds: unknown[] = [];
      const list = hangingList();
      const guarded = guardAuditAdmin(port({ list }), { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      const first = guarded.exportList({ tenantId: "t", limit: 1000 });
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.exportList({ tenantId: "t", limit: 1000 })).toEqual(UNAVAILABLE);

      expect(list).toHaveBeenCalledTimes(1);
      expect(adds).toEqual([{ method: "exportList", outcome: "saturated" }]);
      await vi.advanceTimersByTimeAsync(100);
      await first;
    });

    it("records its durations under exportList", async () => {
      const records: unknown[] = [];
      const guarded = guardAuditAdmin(port({ list: () => Promise.resolve({ ok: true, events: [] }) }), { durationHistogram: { record: (_v, a) => void records.push(a) } });
      await guarded.exportList({ tenantId: "t", limit: 1000 });

      expect(records).toEqual([{ method: "exportList" }]);
    });
  });

  describe("in-flight sub-cap per tenant", () => {
    const hung = () => vi.fn(() => new Promise(() => undefined));

    it("is below the method cap", () => {
      expect(AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT).toBeLessThan(AUDIT_ADMIN_MAX_IN_FLIGHT);
    });

    it("refuses a tenant's call above its sub-cap, uncalled and counted saturated, while another tenant is still served", async () => {
      const adds: unknown[] = [];
      const list = hung();
      const guarded = guardAuditAdmin(port({ list }), { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT }, () => guarded.list({ tenantId: "A", limit: 1 }));
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.list({ tenantId: "A", limit: 1 })).toEqual(UNAVAILABLE);
      expect(adds).toEqual([{ method: "list", outcome: "saturated" }]);
      expect(list).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT);

      const b = guarded.list({ tenantId: "B", limit: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT + 1);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([...held, b]);
    });

    it("takes no shared slot for a refused call", async () => {
      const status = hung();
      const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100 });
      const others = ["B", "C", "D", "E", "F"];
      const held = [...Array.from({ length: 2 * AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT }, () => guarded.status("A")), ...others.map((t) => guarded.status(t))];
      await vi.advanceTimersByTimeAsync(0);
      // A holds its 2 (the rest were refused), B..F hold 1 each: one shared slot is left, so the next tenant is still served.
      const last = guarded.status("G");
      await vi.advanceTimersByTimeAsync(0);

      expect(status).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT);
      expect(status).toHaveBeenLastCalledWith("G");
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([...held, last]);
    });

    it("needs more than two hostile tenants to fill a method for everyone else", async () => {
      const status = hung();
      const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100 });
      const hostile = ["A", "B", "C"].flatMap((t) => [guarded.status(t), guarded.status(t)]);
      await vi.advanceTimersByTimeAsync(0);
      const victim = guarded.status("V");
      await vi.advanceTimersByTimeAsync(0);

      expect(status).toHaveBeenLastCalledWith("V");
      expect(AUDIT_ADMIN_MAX_IN_FLIGHT / AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT).toBe(4);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([...hostile, victim]);
    });

    it("gives a tenant's slot back when the plugin's promise settles, and at the reclaim ceiling, each once", async () => {
      const settles: Array<() => void> = [];
      const status = vi.fn(() => new Promise<unknown>((r) => settles.push(() => r({ ok: true }))));
      const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100, reclaimMs: 1000 });
      const held = [guarded.status("A"), guarded.status("A")];
      await vi.advanceTimersByTimeAsync(0);
      expect(await guarded.status("A")).toEqual(UNAVAILABLE);

      settles[0]!();
      await vi.advanceTimersByTimeAsync(0);
      const third = guarded.status("A");
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenCalledTimes(3);
      expect(await guarded.status("A")).toEqual(UNAVAILABLE);

      await vi.advanceTimersByTimeAsync(1000);
      const fourth = guarded.status("A");
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenCalledTimes(4);
      // A late settle of a reclaimed call frees nothing a second time.
      settles[1]!();
      settles[2]!();
      await vi.advanceTimersByTimeAsync(0);
      const fifth = guarded.status("A");
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenCalledTimes(5);
      expect(await guarded.status("A")).toEqual(UNAVAILABLE);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([...held, third, fourth, fifth]);
    });

    it("counts calls with no resolvable tenant id against one shared key", async () => {
      const status = hung();
      const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100 });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT }, () => guarded.status(undefined as never));
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.status({} as never)).toEqual(UNAVAILABLE);
      expect(status).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(held);
    });
  });

  describe("in-flight cap per method", () => {
    it("answers unavailable at once, uncalled and counted saturated, above the cap", async () => {
      const adds: unknown[] = [];
      const list = vi.fn(() => new Promise(() => undefined));
      const guarded = guardAuditAdmin(port({ list }), { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.list({ tenantId: spread(i), limit: 1 }));
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.list({ tenantId: "t", limit: 1 })).toEqual(UNAVAILABLE);

      expect(list).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT);
      expect(adds).toEqual([{ method: "list", outcome: "saturated" }]);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(held);
    });

    it("logs a saturated call once per method per minute, with the count of the lines held back, and still counts every one", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const adds: unknown[] = [];
      const guarded = guardAuditAdmin(port({ list: vi.fn(() => new Promise(() => undefined)), status: vi.fn(() => new Promise(() => undefined)) }), { timeoutMs: 100, reclaimMs: 10 * AUDIT_WARN_WINDOW_MS, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      const held = [
        ...Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.list({ tenantId: spread(i), limit: 1 })),
        ...Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.status(spread(i))),
      ];
      await vi.advanceTimersByTimeAsync(0);
      warn.mockClear();

      for (let i = 0; i < 5; i++) await guarded.list({ tenantId: "t", limit: 1 });
      await guarded.status("t");
      const saturated = (): unknown[] => warn.mock.calls.filter((c) => (c[1] as { outcome?: string }).outcome === "saturated").map((c) => c[1]);

      expect(saturated()).toEqual([
        { method: "list", tenantId: "t", outcome: "saturated", suppressed: 0 },
        { method: "status", tenantId: "t", outcome: "saturated", suppressed: 0 },
      ]);
      expect(adds).toHaveLength(6);

      warn.mockClear();
      await vi.advanceTimersByTimeAsync(AUDIT_WARN_WINDOW_MS);
      await guarded.list({ tenantId: "t", limit: 1 });

      expect(saturated()).toEqual([{ method: "list", tenantId: "t", outcome: "saturated", suppressed: 4 }]);
      await Promise.all(held);
    });

    it("keeps the slot after the budget until the plugin's promise settles, then gives it back", async () => {
      const settles: Array<() => void> = [];
      const status = vi.fn(() => new Promise<unknown>((r) => settles.push(() => r({ ok: true, status: { backlog: 0, parkedRanges: 0 } }))));
      const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100 });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.status(spread(i)));
      await vi.advanceTimersByTimeAsync(100);
      expect(await Promise.all(held)).toEqual(Array(AUDIT_ADMIN_MAX_IN_FLIGHT).fill(UNAVAILABLE));

      expect(await guarded.status("t")).toEqual(UNAVAILABLE);
      expect(status).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT);

      settles[0]!();
      await vi.advanceTimersByTimeAsync(0);
      const next = guarded.status("t");
      await vi.advanceTimersByTimeAsync(0);
      settles[AUDIT_ADMIN_MAX_IN_FLIGHT]!();
      expect(await next).toEqual({ ok: true, status: { backlog: 0, parkedRanges: 0 } });
    });

    it("counts per method: a stuck list does not block status", async () => {
      const guarded = guardAuditAdmin(port({ list: () => new Promise(() => undefined), status: () => Promise.resolve({ ok: true }) }), { timeoutMs: 100 });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.list({ tenantId: spread(i), limit: 1 }));
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.status("t")).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(held);
    });

    describe("hard ceiling", () => {
      const stick = async (reclaimMs: number | undefined, adds: unknown[] = []) => {
        const settles: Array<() => void> = [];
        const status = vi.fn(() => new Promise<unknown>((r) => settles.push(() => r({ ok: true }))));
        const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100, reclaimMs, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
        const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.status(spread(i)));
        await vi.advanceTimersByTimeAsync(0);
        return { guarded, status, settles, held };
      };

      it("is ten admin budgets", () => {
        expect(AUDIT_ADMIN_RECLAIM_MS).toBe(10 * AUDIT_ADMIN_BUDGET_MS);
      });

      it("gives every slot back at the ceiling, not before, and counts each once", async () => {
        const adds: unknown[] = [];
        const { guarded, status, held } = await stick(1000, adds);
        await vi.advanceTimersByTimeAsync(999);
        expect(await guarded.status("t")).toEqual(UNAVAILABLE);
        expect(status).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT);

        await vi.advanceTimersByTimeAsync(1);
        const next = guarded.status("t");
        await vi.advanceTimersByTimeAsync(0);

        expect(status).toHaveBeenCalledTimes(AUDIT_ADMIN_MAX_IN_FLIGHT + 1);
        expect(adds.filter((a) => (a as { outcome: string }).outcome === "reclaimed")).toEqual(Array(AUDIT_ADMIN_MAX_IN_FLIGHT).fill({ method: "status", outcome: "reclaimed" }));
        await vi.advanceTimersByTimeAsync(100);
        await Promise.all([...held, next]);
      });

      it("lets a late settle free nothing a second time and count nothing", async () => {
        const adds: unknown[] = [];
        const { guarded, status, settles, held } = await stick(1000, adds);
        await vi.advanceTimersByTimeAsync(1000);
        const replacements = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.status(spread(i)));
        await vi.advanceTimersByTimeAsync(0);

        for (const settle of settles.slice(0, AUDIT_ADMIN_MAX_IN_FLIGHT)) settle();
        await vi.advanceTimersByTimeAsync(0);

        expect(await guarded.status("t")).toEqual(UNAVAILABLE);
        expect(status).toHaveBeenCalledTimes(2 * AUDIT_ADMIN_MAX_IN_FLIGHT);
        expect(adds.filter((a) => (a as { outcome: string }).outcome === "reclaimed")).toHaveLength(AUDIT_ADMIN_MAX_IN_FLIGHT);
        await vi.advanceTimersByTimeAsync(100);
        await Promise.all([...held, ...replacements]);
      });

      it("does not reclaim a call that settled in time", async () => {
        const adds: unknown[] = [];
        const guarded = guardAuditAdmin(port({ status: () => Promise.resolve({ ok: true }) }), { reclaimMs: 1000, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
        await guarded.status("t");

        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(5000);
        expect(adds).toEqual([]);
      });

      it("logs the reclaim once per method per minute, naming the tenant but not the error", async () => {
        const warn = vi.mocked(console.warn);
        const { held } = await stick(1000);
        await vi.advanceTimersByTimeAsync(1000);
        await vi.advanceTimersByTimeAsync(100);
        await Promise.all(held);

        const lines = warn.mock.calls.map((c) => c[1] as { outcome?: string }).filter((f) => f.outcome === "reclaimed");
        expect(lines).toEqual([{ method: "status", tenantId: "t0", outcome: "reclaimed", suppressed: 0 }]);
      });

      it("survives a counter that throws", async () => {
        const settles: Array<() => void> = [];
        const guarded = guardAuditAdmin(port({ status: () => new Promise<unknown>((r) => settles.push(() => r({ ok: true }))) }), { timeoutMs: 100, reclaimMs: 1000, counter: { add: () => { throw new Error("meter"); } } });
        const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, (_, i) => guarded.status(spread(i)));
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.all(held);

        const next = guarded.status("t");
        await vi.advanceTimersByTimeAsync(0);
        settles[AUDIT_ADMIN_MAX_IN_FLIGHT]!();
        expect(await next).toEqual({ ok: true });
      });
    });

    it("gives the slot back when the call throws or rejects, so failures never fill the cap", async () => {
      const guarded = guardAuditAdmin(port({ status: () => Promise.reject(new Error("x")), getSiem: () => { throw new Error("y"); } }));

      for (let i = 0; i < AUDIT_ADMIN_MAX_IN_FLIGHT * 3; i++) {
        await guarded.status("t");
        await guarded.getSiem("t");
      }
      const adds: unknown[] = [];
      const again = guardAuditAdmin(port({ status: () => Promise.reject(new Error("x")) }), { counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      for (let i = 0; i < AUDIT_ADMIN_MAX_IN_FLIGHT * 3; i++) await again.status("t");

      expect(adds.every((a) => (a as { outcome: string }).outcome === "failed")).toBe(true);
    });
  });

  describe("duration histogram", () => {
    it("records the real duration by method when the plugin settles, including a settle after the budget", async () => {
      const durations: Array<[number, unknown]> = [];
      const status = vi.fn(() => new Promise((r) => setTimeout(() => r({ ok: true }), 7000)));
      const guarded = guardAuditAdmin(port({ status }), { timeoutMs: 100, durationHistogram: { record: (v, a) => void durations.push([v, a]) } });

      expect(await (async () => { const p = guarded.status("A"); await vi.advanceTimersByTimeAsync(100); return p; })()).toEqual(UNAVAILABLE);
      expect(durations).toEqual([]);
      await vi.advanceTimersByTimeAsync(7000);

      expect(durations).toEqual([[7, { method: "status" }]]);
    });

    it("records nothing for a call refused as saturated, and survives a throwing histogram", async () => {
      const durations: unknown[] = [];
      const list = vi.fn(() => new Promise(() => undefined));
      const guarded = guardAuditAdmin(port({ list, status: async () => ({ ok: true, status: { backlog: 0, parkedRanges: 0 } }) }), { timeoutMs: 100, durationHistogram: { record: (v) => void durations.push(v) } });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT }, () => guarded.list({ tenantId: "A", limit: 1 }));
      await vi.advanceTimersByTimeAsync(0);
      await guarded.list({ tenantId: "A", limit: 1 });
      expect(durations).toEqual([]);

      const broken = guardAuditAdmin(port({ status: async () => ({ ok: true, status: { backlog: 0, parkedRanges: 0 } }) }), { durationHistogram: { record: () => { throw new Error("meter"); } } });
      expect(await broken.status("A")).toEqual({ ok: true, status: { backlog: 0, parkedRanges: 0 } });
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(held);
    });
  });
});
