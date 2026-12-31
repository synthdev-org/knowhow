import type { AuditAdminPort } from "@knowhow/tier1-ports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIT_ADMIN_MAX_IN_FLIGHT, guardAuditAdmin } from "./audit-admin-guard.js";
import { AUDIT_WARN_WINDOW_MS } from "./warn-window.js";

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
      { method: "status", tenantId: "t-7", outcome: "failed", error: "Error" },
      { method: "putRetention", tenantId: "t-8", outcome: "timeout", error: "Error" },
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

    expect(seeded).toHaveLength(24);
    expect(seeded.every(([n]) => n === 0)).toBe(true);
    expect(new Set(seeded.map(([, a]) => JSON.stringify(a))).size).toBe(24);
  });

  describe("in-flight cap per method", () => {
    it("answers unavailable at once, uncalled and counted saturated, above the cap", async () => {
      const adds: unknown[] = [];
      const list = vi.fn(() => new Promise(() => undefined));
      const guarded = guardAuditAdmin(port({ list }), { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, () => guarded.list({ tenantId: "t", limit: 1 }));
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
      const guarded = guardAuditAdmin(port({ list: vi.fn(() => new Promise(() => undefined)), status: vi.fn(() => new Promise(() => undefined)) }), { timeoutMs: 100, counter: { add: (n, a) => void (n > 0 && adds.push(a)) } });
      const held = [
        ...Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, () => guarded.list({ tenantId: "t", limit: 1 })),
        ...Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, () => guarded.status("t")),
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
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, () => guarded.status("t"));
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
      const held = Array.from({ length: AUDIT_ADMIN_MAX_IN_FLIGHT }, () => guarded.list({ tenantId: "t", limit: 1 }));
      await vi.advanceTimersByTimeAsync(0);

      expect(await guarded.status("t")).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(held);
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
});
