// lexlegis law (low level, time): the budgets and caps the host ships with, on a fake clock (docs/tenant-guides/audit-export.md). The other laws shrink these
// to a few milliseconds to run fast; this one runs the REAL defaults, so a changed constant or a budget that is not applied is seen.
//  - the emitter records the real duration of every call that settles once, even after its budget ran out, and none for one that never settles;
//  - the emitter gives the plugin 3 s per event: an answer at 2.999 s is `sent`, one at 3.001 s (or never) is `timeout`, never both, and a late answer is not counted again;
//  - at most 32 events are with the plugin at once, however long they hang: the 33rd and every later one is `dropped` without a sink call, even after the budgets have run out
//    (a slot is held until the plugin call settles), and one answer frees exactly one slot;
//  - a call that never settles keeps its slot for 30 s (10 budgets) and then gives it back: every such call is counted once on the separate `reclaimed` counter (it already has its one `timeout` outcome), the slots take the next
//    32 events, and the hung calls settling afterwards free nothing a second time (the 33rd event is still dropped);
//  - the management port gets 5 s per call and `testSiem` 8 s: an answer at 6 s is accepted by `testSiem` and refused (503 path: `unavailable`, counted `timeout`) by every other method;
//  - 2 management calls of one method hang for one tenant: a third from that tenant is refused until the 50 s ceiling while another tenant is served;
//  - a management call that never settles keeps its slot for 50 s (10 admin budgets) and then gives it back, counted once as `reclaimed`: a call at 49.999 s is still refused without reaching the plugin, one at 50 s reaches it;
//  - the exported constants are the numbers the guide states (audit write bucket 20 tokens refilling one an hour, export bucket 20 refilling one per 3 minutes, read bucket 60 refilling one a second, 2 management calls in flight per method per tenant, 15 s tick, 25 s tick timeout, 250 s tick hard ceiling, 60 s tick warn window, 3 s, 32, 30 s reclaim ceiling, 60 s, 5 s, 8 s, 50 s admin reclaim ceiling, 5,000,000 events, 10 minutes).
import { vi } from "vitest";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditAdminPort, AuditEvent } from "@knowhow/tier1-ports";

import { AUDIT_TICK_HARD_CEILING_MS, AUDIT_TICK_INTERVAL_MS, AUDIT_TICK_TIMEOUT_MS, AUDIT_TICK_WARN_WINDOW_MS } from "../apps/server/src/bootstrap/audit-tick.ts";
import { AUDIT_EXPORT_TENANT_LIMIT, AUDIT_READ_TENANT_LIMIT, AUDIT_SIEM_DELETE_TENANT_LIMIT, AUDIT_TENANT_LIMIT } from "../packages/accounts/src/adapters/http/rate-limiter.ts";
import { AUDIT_EXPORT_MAX_EVENTS, AUDIT_EXPORT_MAX_MS } from "../packages/accounts/src/adapters/http/audit-handlers.ts";
import { AUDIT_ADMIN_BUDGET_MS, AUDIT_ADMIN_MAX_IN_FLIGHT, AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT, AUDIT_ADMIN_RECLAIM_MS, AUDIT_EXPORT_LIST_MAX_IN_FLIGHT, AUDIT_EXPORT_LIST_MAX_IN_FLIGHT_PER_TENANT, AUDIT_TEST_BUDGET_MS, guardAuditAdmin } from "../packages/accounts/src/app/audit-admin-guard.ts";
import { AUDIT_EMIT_BUDGET_MS, AUDIT_EMIT_RECLAIM_FACTOR, AUDIT_EMIT_RECLAIM_MS, AUDIT_MAX_IN_FLIGHT, AUDIT_WARN_WINDOW_MS, PluginAuditEmitter } from "../packages/accounts/src/app/plugin-audit-emitter.ts";

const METHODS = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"] as const;
const event = (n: number): AuditEvent => ({ schemaVersion: 1, eventId: `e-${n}`, occurredAt: "2026-01-01T00:00:00.000Z", tenantId: "t", actor: { userId: "u", role: "admin" }, action: "POST /x", outcome: "success", status: 200, targetIds: [] });

class AuditDefaultBudgetsLaw extends Law {
  violations: string[] = [];
  given() {
    this.violations = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  }
  afterRun() { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); }

  actions() {
    return [
      // One event at the budget's edge.
      action("emit at the edge", { delay: Gen.choice([0, 1, AUDIT_EMIT_BUDGET_MS - 1, AUDIT_EMIT_BUDGET_MS + 1, 2 * AUDIT_EMIT_BUDGET_MS, -1]) }, async ({ delay }) => {
        const counts: string[] = [];
        const durations: number[] = [];
        let calls = 0;
        const emitter = new PluginAuditEmitter({
          durationHistogram: { record: (v: number) => void durations.push(v) },
          sink: { record: () => { calls++; return delay < 0 ? new Promise<never>(() => undefined) : new Promise((r) => setTimeout(() => r({ ok: true as const }), delay)); } },
          counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && counts.push(String(a?.outcome))) } as never,
        });
        emitter.emit(event(1));
        await vi.advanceTimersByTimeAsync(AUDIT_EMIT_BUDGET_MS - 2);
        const early = [...counts];
        await vi.advanceTimersByTimeAsync(3 * AUDIT_EMIT_BUDGET_MS);
        const want = delay >= 0 && delay < AUDIT_EMIT_BUDGET_MS ? ["sent"] : ["timeout"];
        // The real duration is recorded once, at the settle, even when the settle came after the budget (and already counted `timeout`); a call that never settles records none.
        if (JSON.stringify(durations) !== JSON.stringify(delay < 0 ? [] : [delay / 1000])) this.violations.push(`delay ${delay}: durations ${JSON.stringify(durations)}`);
        if (calls !== 1) this.violations.push(`delay ${delay}: ${calls} sink calls`);
        if (JSON.stringify(early) !== JSON.stringify(delay >= 0 && delay <= AUDIT_EMIT_BUDGET_MS - 2 ? ["sent"] : [])) this.violations.push(`delay ${delay}: counted ${JSON.stringify(early)} before the budget was up`);
        if (JSON.stringify(counts) !== JSON.stringify(want)) this.violations.push(`delay ${delay}: counted ${JSON.stringify(counts)}, expected ${JSON.stringify(want)}`);
      }),

      // The cap: 32 hung events fill the slots, the rest are dropped, a slot is not freed by the budget running out, and one answer frees one slot.
      action("fill the slots", { extra: Gen.int(1, 5), waitPastBudget: Gen.bool() }, async ({ extra, waitPastBudget }) => {
        const counts: string[] = [];
        const resolvers: Array<() => void> = [];
        let calls = 0;
        const emitter = new PluginAuditEmitter({
          sink: { record: () => { calls++; return new Promise((r) => resolvers.push(() => r({ ok: true as const }))); } },
          counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && counts.push(String(a?.outcome))) } as never,
        });
        for (let i = 0; i < AUDIT_MAX_IN_FLIGHT + extra; i++) emitter.emit(event(i));
        await vi.advanceTimersByTimeAsync(1);
        if (calls !== AUDIT_MAX_IN_FLIGHT) this.violations.push(`${calls} sink calls for ${AUDIT_MAX_IN_FLIGHT + extra} events, expected ${AUDIT_MAX_IN_FLIGHT}`);
        if (counts.filter((c) => c === "dropped").length !== extra) this.violations.push(`${counts.filter((c) => c === "dropped").length} dropped, expected ${extra}`);
        if (waitPastBudget) {
          await vi.advanceTimersByTimeAsync(AUDIT_EMIT_BUDGET_MS + 1);
          if (counts.filter((c) => c === "timeout").length !== AUDIT_MAX_IN_FLIGHT) this.violations.push(`${counts.filter((c) => c === "timeout").length} timeouts after the budget, expected ${AUDIT_MAX_IN_FLIGHT}`);
        }
        emitter.emit(event(900));
        await vi.advanceTimersByTimeAsync(1);
        if (calls !== AUDIT_MAX_IN_FLIGHT) this.violations.push("a slot was freed before the plugin call settled");
        resolvers[0]?.();
        await vi.advanceTimersByTimeAsync(1);
        emitter.emit(event(901));
        emitter.emit(event(902));
        await vi.advanceTimersByTimeAsync(1);
        if (calls !== AUDIT_MAX_IN_FLIGHT + 1) this.violations.push(`one answer freed ${calls - AUDIT_MAX_IN_FLIGHT} slots, expected exactly 1`);
        for (const r of resolvers) r();
        await vi.advanceTimersByTimeAsync(1);
      }),

      // The hard ceiling: hung calls give their slots back after 30 s, are counted once, and a late settle frees nothing twice.
      action("hang past the ceiling", { extra: Gen.int(1, 4), settleLate: Gen.bool() }, async ({ extra, settleLate }) => {
        const counts: string[] = [];
        const resolvers: Array<() => void> = [];
        let calls = 0;
        const reclaimedAdds: number[] = [];
        const emitter = new PluginAuditEmitter({
          sink: { record: () => { calls++; return new Promise((r) => resolvers.push(() => r({ ok: true as const }))); } },
          counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && counts.push(String(a?.outcome))) } as never,
          reclaimedCounter: { add: (v: number) => void (v > 0 && reclaimedAdds.push(v)) } as never,
        });
        for (let i = 0; i < AUDIT_MAX_IN_FLIGHT + extra; i++) emitter.emit(event(i));
        await vi.advanceTimersByTimeAsync(AUDIT_EMIT_RECLAIM_MS - 1);
        emitter.emit(event(800));
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== AUDIT_MAX_IN_FLIGHT) this.violations.push(`a slot was reclaimed before the ceiling (${calls} sink calls)`);
        if (reclaimedAdds.length > 0) this.violations.push("a call was counted reclaimed before the ceiling");
        await vi.advanceTimersByTimeAsync(1);
        const reclaimed = reclaimedAdds.length;
        if (reclaimed !== AUDIT_MAX_IN_FLIGHT) this.violations.push(`${reclaimed} calls counted reclaimed at the ceiling, expected ${AUDIT_MAX_IN_FLIGHT}`);
        for (let i = 0; i < AUDIT_MAX_IN_FLIGHT + 1; i++) emitter.emit(event(900 + i));
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== 2 * AUDIT_MAX_IN_FLIGHT) this.violations.push(`${calls - AUDIT_MAX_IN_FLIGHT} events sent after the reclaim, expected ${AUDIT_MAX_IN_FLIGHT}`);
        if (settleLate) {
          for (const r of resolvers.slice(0, AUDIT_MAX_IN_FLIGHT)) r();
          await vi.advanceTimersByTimeAsync(0);
          emitter.emit(event(990));
          await vi.advanceTimersByTimeAsync(0);
          if (calls !== 2 * AUDIT_MAX_IN_FLIGHT) this.violations.push("a reclaimed call settling late freed a second slot");
        }
        for (const r of resolvers) r();
        await vi.advanceTimersByTimeAsync(AUDIT_EMIT_RECLAIM_MS * 2);
        if (reclaimedAdds.length !== AUDIT_MAX_IN_FLIGHT || reclaimedAdds.some((v) => v !== 1)) this.violations.push(`reclaimed counted ${JSON.stringify(reclaimedAdds)} in all, expected ${AUDIT_MAX_IN_FLIGHT} ones`);
        // One outcome per offered event: the reclaim is not a second outcome of a call that already timed out.
        const offered = 2 * AUDIT_MAX_IN_FLIGHT + extra + 1 + 1 + (settleLate ? 1 : 0);
        if (counts.length !== offered) this.violations.push(`${offered} events offered but ${counts.length} outcomes counted (${JSON.stringify(counts)})`);
      }),

      // The management port at its budgets: 5 s for every method, 8 s for testSiem.
      action("guard at the edge", { method: Gen.choice([...METHODS]), delay: Gen.choice([1, AUDIT_ADMIN_BUDGET_MS - 1, AUDIT_ADMIN_BUDGET_MS + 1, 6000, AUDIT_TEST_BUDGET_MS - 1, AUDIT_TEST_BUDGET_MS + 1]) }, async ({ method, delay }) => {
        const counts: Array<Record<string, string> | undefined> = [];
        const port = Object.fromEntries(METHODS.map((m) => [m, () => new Promise((r) => setTimeout(() => r({ ok: true, from: m }), delay))])) as unknown as AuditAdminPort;
        const guarded = guardAuditAdmin(port, { counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && counts.push(a)) } as never });
        let result: unknown;
        const pending = (guarded[method] as (...a: unknown[]) => Promise<unknown>)(method === "list" ? { tenantId: "t", limit: 1 } : "t").then((r) => { result = r; });
        const budget = method === "testSiem" ? AUDIT_TEST_BUDGET_MS : AUDIT_ADMIN_BUDGET_MS;
        await vi.advanceTimersByTimeAsync(Math.min(delay, budget) + 1);
        await pending;
        const answers = delay < budget;
        const want = answers ? { ok: true, from: method } : { ok: false, reason: "unavailable" };
        if (JSON.stringify(result) !== JSON.stringify(want)) this.violations.push(`${method} answering after ${delay} ms: ${JSON.stringify(result)}, expected ${JSON.stringify(want)}`);
        if (answers ? counts.length !== 0 : JSON.stringify(counts) !== JSON.stringify([{ method, outcome: "timeout" }])) this.violations.push(`${method} after ${delay} ms: counted ${JSON.stringify(counts)}`);
        await vi.advanceTimersByTimeAsync(AUDIT_TEST_BUDGET_MS + 1);
      }),

      // The management port's hard ceiling: 8 hung calls hold a method's slots for 50 s, then the plugin is called again.
      action("guard hang past the ceiling", { method: Gen.choice([...METHODS]) }, async ({ method }) => {
        const outcomes: string[] = [];
        let calls = 0;
        const port = Object.fromEntries(METHODS.map((m) => [m, () => { if (m === method) calls++; return new Promise(() => undefined); }])) as unknown as AuditAdminPort;
        const guarded = guardAuditAdmin(port, { counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && a?.method === method && outcomes.push(String(a.outcome))) } as never });
        const call = (tenant = "t"): Promise<unknown> => (guarded[method] as (...a: unknown[]) => Promise<unknown>)(method === "list" ? { tenantId: tenant, limit: 1 } : tenant);
        // Spread over tenants so the per-tenant sub-cap is not what refuses them.
        for (let i = 0; i < AUDIT_ADMIN_MAX_IN_FLIGHT; i++) void call(`t${Math.floor(i / AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT)}`);
        await vi.advanceTimersByTimeAsync(AUDIT_ADMIN_RECLAIM_MS - 1);
        const before = calls;
        const refused = call();
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== before || (await refused as { ok: boolean }).ok !== false) this.violations.push(`${method}: a call just before the ceiling reached the plugin`);
        if (outcomes.includes("reclaimed")) this.violations.push(`${method}: counted reclaimed before the ceiling`);
        await vi.advanceTimersByTimeAsync(1);
        void call();
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== before + 1) this.violations.push(`${method}: a call at the ceiling did not reach the plugin`);
        const reclaimed = outcomes.filter((o) => o === "reclaimed").length;
        if (reclaimed !== AUDIT_ADMIN_MAX_IN_FLIGHT) this.violations.push(`${method}: ${reclaimed} counted reclaimed, expected ${AUDIT_ADMIN_MAX_IN_FLIGHT}`);
        await vi.advanceTimersByTimeAsync(AUDIT_ADMIN_RECLAIM_MS * 2);
        if (outcomes.filter((o) => o === "reclaimed").length !== AUDIT_ADMIN_MAX_IN_FLIGHT + 1) this.violations.push(`${method}: the call at the ceiling was not reclaimed once in its turn`);
      }),

      // The per-tenant sub-cap: 2 hung calls of a method hold one tenant's share for 50 s, then it is served again; another tenant is served throughout.
      action("guard tenant sub-cap", { method: Gen.choice([...METHODS]) }, async ({ method }) => {
        let calls = 0;
        const port = Object.fromEntries(METHODS.map((m) => [m, () => { if (m === method) calls++; return new Promise(() => undefined); }])) as unknown as AuditAdminPort;
        const guarded = guardAuditAdmin(port);
        const call = (tenant: string): Promise<unknown> => (guarded[method] as (...a: unknown[]) => Promise<unknown>)(method === "list" ? { tenantId: tenant, limit: 1 } : tenant);
        for (let i = 0; i < AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT; i++) void call("a");
        await vi.advanceTimersByTimeAsync(AUDIT_ADMIN_RECLAIM_MS - 1);
        const refused = call("a");
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT || (await refused as { ok: boolean }).ok !== false) this.violations.push(`${method}: a tenant's call above its sub-cap reached the plugin`);
        void call("b");
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT + 1) this.violations.push(`${method}: another tenant was refused while the first held its sub-cap`);
        await vi.advanceTimersByTimeAsync(1);
        void call("a");
        await vi.advanceTimersByTimeAsync(0);
        if (calls !== AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT + 2) this.violations.push(`${method}: the tenant's sub-cap was not given back at the reclaim ceiling`);
        await vi.advanceTimersByTimeAsync(AUDIT_ADMIN_RECLAIM_MS * 2);
      }),

      // The export's page fetches have their own allowance: a tenant at its ordinary per-tenant limit of hung reads still gets one page fetch, a second of the same tenant is refused (counted under exportList), and ordinary reads are unaffected.
      action("guard export list allowance", {}, async () => {
        let listCalls = 0;
        const counts: Array<Record<string, string> | undefined> = [];
        const port = Object.fromEntries(METHODS.map((m) => [m, () => { if (m === "list") listCalls++; return new Promise(() => undefined); }])) as unknown as AuditAdminPort;
        const guarded = guardAuditAdmin(port, { counter: { add: (v: number, a?: Record<string, string>) => void (v > 0 && counts.push(a)) } as never });
        for (let i = 0; i < AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT; i++) void guarded.list({ tenantId: "a", limit: 1 });
        void guarded.exportList({ tenantId: "a", limit: 1000 });
        await vi.advanceTimersByTimeAsync(0);
        if (listCalls !== AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT + 1) this.violations.push(`a page fetch was refused while the tenant held its ordinary read allowance (${listCalls} plugin calls)`);
        const second = await guarded.exportList({ tenantId: "a", limit: 1000 });
        if ((second as { ok: boolean }).ok !== false || listCalls !== AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT + 1 || JSON.stringify(counts) !== JSON.stringify([{ method: "exportList", outcome: "saturated" }])) this.violations.push(`a second page fetch of one tenant: ${JSON.stringify(second)}, counted ${JSON.stringify(counts)}`);
        for (let i = 1; i < AUDIT_EXPORT_LIST_MAX_IN_FLIGHT; i++) void guarded.exportList({ tenantId: `e${i}`, limit: 1000 });
        await vi.advanceTimersByTimeAsync(0);
        const before = listCalls;
        const refused = await guarded.exportList({ tenantId: "z", limit: 1000 });
        void guarded.list({ tenantId: "z", limit: 1 });
        await vi.advanceTimersByTimeAsync(0);
        if ((refused as { ok: boolean }).ok !== false || listCalls !== before + 1) this.violations.push(`above the export allowance: page fetch ${JSON.stringify(refused)}, ordinary read reached the plugin ${listCalls - before} times, expected 1`);
        await vi.advanceTimersByTimeAsync(AUDIT_ADMIN_RECLAIM_MS * 2);
      }),

      action("constants", {}, () => {
        const want: Record<string, [number, number]> = {
          "tick interval": [AUDIT_TICK_INTERVAL_MS, 15_000], "tick timeout": [AUDIT_TICK_TIMEOUT_MS, 25_000], "tick warn window": [AUDIT_TICK_WARN_WINDOW_MS, 60_000], "tick hard ceiling": [AUDIT_TICK_HARD_CEILING_MS, 250_000], "emit budget": [AUDIT_EMIT_BUDGET_MS, 3000], "in flight": [AUDIT_MAX_IN_FLIGHT, 32], "reclaim ceiling": [AUDIT_EMIT_RECLAIM_MS, 30_000], "reclaim factor": [AUDIT_EMIT_RECLAIM_FACTOR, 10],
          "warn window": [AUDIT_WARN_WINDOW_MS, 60_000], "admin budget": [AUDIT_ADMIN_BUDGET_MS, 5000], "test budget": [AUDIT_TEST_BUDGET_MS, 8000], "admin reclaim ceiling": [AUDIT_ADMIN_RECLAIM_MS, 50_000], "export events": [AUDIT_EXPORT_MAX_EVENTS, 5_000_000], "export time": [AUDIT_EXPORT_MAX_MS, 600_000], "audit bucket capacity": [AUDIT_TENANT_LIMIT.capacity, 20], "audit bucket seconds per token": [Math.round(1 / AUDIT_TENANT_LIMIT.refillPerSecond), 3600],
          "per-tenant in flight": [AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT, 2], "admin in flight": [AUDIT_ADMIN_MAX_IN_FLIGHT, 8], "export list in flight": [AUDIT_EXPORT_LIST_MAX_IN_FLIGHT, 4], "export list per-tenant in flight": [AUDIT_EXPORT_LIST_MAX_IN_FLIGHT_PER_TENANT, 1],
          "export bucket capacity": [AUDIT_EXPORT_TENANT_LIMIT.capacity, 20], "export bucket seconds per token": [Math.round(1 / AUDIT_EXPORT_TENANT_LIMIT.refillPerSecond), 180],
          "read bucket capacity": [AUDIT_READ_TENANT_LIMIT.capacity, 60], "read bucket seconds per token": [Math.round(1 / AUDIT_READ_TENANT_LIMIT.refillPerSecond), 1],
          "siem delete bucket capacity": [AUDIT_SIEM_DELETE_TENANT_LIMIT.capacity, 20], "siem delete bucket seconds per token": [Math.round(1 / AUDIT_SIEM_DELETE_TENANT_LIMIT.refillPerSecond), 600],
        };
        for (const [name, [have, doc]] of Object.entries(want)) if (have !== doc) this.violations.push(`${name} is ${have}, the guide says ${doc}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditDefaultBudgetsLaw());
