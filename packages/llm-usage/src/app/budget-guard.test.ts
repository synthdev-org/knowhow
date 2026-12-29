import { describe, expect, it } from "vitest";

import type { BudgetMetrics, BudgetStopReason } from "../domain/budget-metrics.js";
import type { UsageSummaryOpts, UsageSummaryRow } from "../domain/usage-query.js";
import { BudgetGuard, GuardedRunner, type BudgetCheckInput } from "./budget-guard.js";

function row(groupKey: string, costUsd: number | null, callCount = 1): UsageSummaryRow {
  return { groupKey, inputTokens: 0, outputTokens: 0, costUsd, callCount, errorCount: 0 };
}

class FakeUsage {
  rows: UsageSummaryRow[] = [];
  opts: UsageSummaryOpts[] = [];
  fail = false;
  async summarize(_t: string, o: UsageSummaryOpts): Promise<UsageSummaryRow[]> {
    this.opts.push(o);
    if (this.fail) throw new Error("db down");
    return this.rows;
  }
}

function setup(now = "2026-12-27T10:00:00Z") {
  const usage = new FakeUsage();
  const clock = { now: new Date(now) };
  const stops: BudgetStopReason[] = [];
  const stopJobs: string[] = [];
  const checks: string[] = [];
  const extra = { alerts: 0, unpriced: 0, durations: [] as number[] };
  const logs: Array<{ level: string; event: string; fields: Record<string, unknown> }> = [];
  const metrics: BudgetMetrics = {
    budgetStop: (j, r) => {
      stopJobs.push(j);
      stops.push(r);
    },
    budgetAlert: () => void extra.alerts++,
    budgetCheck: (_j, d) => checks.push(d),
    budgetUnpricedOk: () => void extra.unpriced++,
    budgetCheckDuration: (_j, sec) => extra.durations.push(sec),
  };
  const log = (level: string) => (event: string, fields: Record<string, unknown>) => void logs.push({ level, event, fields });
  let tick = 0;
  const guard = new BudgetGuard(usage, () => clock.now, metrics, "observations", { warn: log("warn"), error: log("error"), info: log("info") }, () => (tick += 5));
  return { usage, clock, guard, stops, stopJobs, checks, extra, logs };
}

const base: BudgetCheckInput = {
  tenantId: "t1",
  limitMicroUsd: 1_000_000,
  period: "daily",
  perRunTokenCap: null,
  runTokensSoFar: 0,
};

describe("BudgetGuard", () => {
  it("stops before the next call once spend crosses the limit mid-run", async () => {
    const { usage, guard, stops, stopJobs } = setup();
    const runner = new GuardedRunner(1);
    let calls = 0;
    const attempt = () =>
      runner.run(
        () => guard.checkBeforeCall(base),
        async () => {
          calls++;
          usage.rows = [row("observations_grouping", 0.4 * calls)]; // each call costs 0.4 USD
        },
      );
    const results = [await attempt(), await attempt(), await attempt(), await attempt()];
    expect(calls).toBe(3); // 0.4, 0.8, 1.2 -> the 4th check refuses
    expect(results[3]).toEqual({ ran: false, reason: "period_limit" });
    expect(runner.stopReason).toBe("period_limit");
    expect(stops).toContain("period_limit");
    expect(new Set(stopJobs)).toEqual(new Set(["observations"]));
  });

  it("sums only observations call sites and queries the UTC period window", async () => {
    const { usage, guard, clock } = setup("2026-12-31T23:59:59Z");
    usage.rows = [row("observations_grouping", 0.3), row("observations_belief", 0.3), row("layer1_prefix_fusion", 99)];
    const d = await guard.checkBeforeCall({ ...base, period: "monthly" });
    expect(d).toEqual({ kind: "ok", spendMicroUsd: 600_000 });
    expect(usage.opts[0]).toMatchObject({ from: "2026-12-01T00:00:00.000Z", groupBy: "call_site" });
    await guard.checkBeforeCall({ ...base, period: "daily" });
    expect(usage.opts[1]!.from).toBe("2026-12-31T00:00:00.000Z");
    clock.now = new Date("2027-01-01T00:00:00Z");
    await guard.checkBeforeCall({ ...base, period: "daily" });
    expect(usage.opts[2]!.from).toBe("2027-01-01T00:00:00.000Z");
  });

  it("applies a changed limit on the next check", async () => {
    const { usage, guard } = setup();
    usage.rows = [row("observations_belief", 0.5)];
    expect((await guard.checkBeforeCall(base)).kind).toBe("ok");
    expect(await guard.checkBeforeCall({ ...base, limitMicroUsd: 400_000 })).toEqual({ kind: "stop", reason: "period_limit" });
  });

  it("stops on the per-run token cap without reading spend", async () => {
    const { usage, guard } = setup();
    const d = await guard.checkBeforeCall({ ...base, perRunTokenCap: 100, runTokensSoFar: 100 });
    expect(d).toEqual({ kind: "stop", reason: "run_token_cap" });
    expect(usage.opts).toHaveLength(0);
  });

  it("never counts NULL cost as zero: without a money limit it falls back to the token cap, or stops when there is none", async () => {
    const { usage, guard } = setup();
    usage.rows = [row("observations_grouping", null, 3), row("observations_belief", 0.1)];
    const noLimit = { ...base, limitMicroUsd: null };
    expect(await guard.checkBeforeCall({ ...noLimit, perRunTokenCap: 500 })).toEqual({ kind: "ok", spendMicroUsd: null });
    expect(await guard.checkBeforeCall(noLimit)).toEqual({ kind: "stop", reason: "unpriced_no_cap" });
    expect(await guard.checkBeforeCall({ ...noLimit, perRunTokenCap: 500, runTokensSoFar: 500 })).toEqual({ kind: "stop", reason: "run_token_cap" });
  });

  it("fails closed when a money limit is set and the period is unpriced, even with a token cap", async () => {
    const { usage, guard, stops } = setup();
    usage.rows = [row("observations_grouping", null, 3), row("observations_belief", 0.1)];
    expect(await guard.checkBeforeCall({ ...base, perRunTokenCap: 500 })).toEqual({ kind: "stop", reason: "unpriced_limit" });
    expect(stops).toEqual(["unpriced_limit"]);
  });

  it("stops on the priced lower bound when it already crosses the limit, even with another unpriced row", async () => {
    const { usage, guard, stops, stopJobs } = setup();
    usage.rows = [row("observations_grouping", null, 3), row("observations_belief", 1.5)];
    expect(await guard.checkBeforeCall({ ...base, perRunTokenCap: 500 })).toEqual({ kind: "stop", reason: "period_limit" });
    expect(await guard.checkBeforeCall({ ...base, limitMicroUsd: null, perRunTokenCap: 500 })).toEqual({ kind: "ok", spendMicroUsd: null });
    expect(stops).toContain("period_limit");
    expect(new Set(stopJobs)).toEqual(new Set(["observations"]));
  });

  it("a NULL-cost row with zero calls is not unpriced", async () => {
    const { usage, guard } = setup();
    usage.rows = [row("observations_grouping", null, 0)];
    expect(await guard.checkBeforeCall(base)).toEqual({ kind: "ok", spendMicroUsd: 0 });
  });

  it("fires the alert once per tenant and period window", async () => {
    const { usage, guard, clock } = setup();
    usage.rows = [row("observations_grouping", 0.85)];
    const input = { ...base, alertPct: 80 };
    const first = await guard.checkBeforeCall(input);
    expect(first).toMatchObject({ kind: "ok", alert: { percent: 80, spendMicroUsd: 850_000 } });
    expect((await guard.checkBeforeCall(input) as { alert?: unknown }).alert).toBeUndefined();
    clock.now = new Date("2026-12-28T00:00:01Z");
    expect(await guard.checkBeforeCall(input)).toMatchObject({ alert: { percent: 80 } });
  });

  it("fails closed when the ledger cannot be read", async () => {
    const { usage, guard, stops } = setup();
    usage.fail = true;
    expect(await guard.checkBeforeCall(base)).toEqual({ kind: "stop", reason: "spend_unreadable" });
    expect(stops).toEqual(["spend_unreadable"]);
  });

  it("emits only closed-enum metric values", async () => {
    const { usage, guard, stops, stopJobs } = setup();
    usage.rows = [row("observations_grouping", 2)];
    await guard.checkBeforeCall(base);
    await guard.checkBeforeCall({ ...base, perRunTokenCap: 1, runTokensSoFar: 1 });
    usage.rows = [row("observations_grouping", null)];
    await guard.checkBeforeCall(base);
    const allowed = ["period_limit", "run_token_cap", "unpriced_no_cap", "unpriced_limit", "spend_unreadable"];
    expect(stops).toEqual(["period_limit", "run_token_cap", "unpriced_limit"]);
    for (const s of stops) expect(allowed).toContain(s);
    expect(stops).toContain("period_limit");
    expect(new Set(stopJobs)).toEqual(new Set(["observations"]));
  });
});

describe("BudgetGuard observability", () => {
  it("logs a stop with tenant and figures, and counts every check by decision", async () => {
    const { usage, guard, checks, logs } = setup();
    usage.rows = [row("observations_grouping", 2)];
    await guard.checkBeforeCall({ ...base, runTokensSoFar: 7 });
    usage.rows = [];
    await guard.checkBeforeCall(base);
    expect(checks).toEqual(["stop", "ok"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: "warn", event: "memory.budget_stop", fields: { tenantId: "t1", reason: "period_limit", spendMicroUsd: 2_000_000, limitMicroUsd: 1_000_000 } });
  });

  it("logs the error class once when the ledger cannot be read, next to the stop", async () => {
    const { usage, guard, logs } = setup();
    usage.fail = true;
    await guard.checkBeforeCall(base);
    expect(logs.map((l) => `${l.level}:${l.event}`)).toEqual(["error:memory.budget_spend_unreadable", "warn:memory.budget_stop"]);
    expect(logs[0]!.fields).toMatchObject({ tenantId: "t1", errorClass: "Error", message: "db down" });
  });

  it("counts and logs an unpriced pass on the token cap, and times the ledger read in seconds", async () => {
    const { usage, guard, extra, logs } = setup();
    usage.rows = [row("observations_grouping", null, 3)];
    await guard.checkBeforeCall({ ...base, limitMicroUsd: null, perRunTokenCap: 500 });
    expect(extra.unpriced).toBe(1);
    expect(extra.durations).toHaveLength(1);
    expect(extra.durations[0]).toBeGreaterThan(0);
    expect(logs[0]).toMatchObject({ level: "warn", event: "memory.budget_unpriced_ok" });
  });

  it("counts and logs the alert once per window, and prunes older windows of the same tenant and period", async () => {
    const { usage, guard, clock, extra, logs } = setup();
    usage.rows = [row("observations_grouping", 0.85)];
    const input = { ...base, alertPct: 80 };
    await guard.checkBeforeCall(input);
    await guard.checkBeforeCall(input);
    expect(extra.alerts).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: "info", event: "memory.budget_alert", fields: { tenantId: "t1", percent: 80, spendMicroUsd: 850_000 } });
    clock.now = new Date("2026-12-28T00:00:01Z");
    await guard.checkBeforeCall(input);
    clock.now = new Date("2026-12-27T10:00:00Z"); // a stale window re-alerts only if it was pruned
    expect((await guard.checkBeforeCall(input) as { alert?: unknown }).alert).toBeDefined();
    expect(extra.alerts).toBe(3);
  });
});

describe("BudgetGuard reflect job", () => {
  it("counts only memory_reflect rows: observations and wiki spend never move it, and its own spend stops it", async () => {
    const usage = new FakeUsage();
    const jobs: string[] = [];
    const metrics: BudgetMetrics = { budgetStop: (j) => jobs.push(j), budgetAlert: () => {}, budgetCheck: () => {}, budgetUnpricedOk: () => {}, budgetCheckDuration: () => {} };
    const guard = new BudgetGuard(usage, () => new Date("2026-12-27T10:00:00Z"), metrics, "reflect");
    usage.rows = [row("observations_belief", 9), row("search_answer_synthesis", 9), row("memory_reflect", 0.5)];
    expect((await guard.checkBeforeCall(base)).kind).toBe("ok");
    usage.rows = [row("memory_reflect", 1.5)];
    expect(await guard.checkBeforeCall(base)).toEqual({ kind: "stop", reason: "period_limit" });
    expect(jobs).toEqual(["reflect"]);
  });

  it("an observations guard ignores memory_reflect rows", async () => {
    const t = setup();
    t.usage.rows = [row("memory_reflect", 9)];
    expect((await t.guard.checkBeforeCall(base)).kind).toBe("ok");
  });

  it("fails closed on an unpriced reflect period when a money limit is set", async () => {
    const usage = new FakeUsage();
    const guard = new BudgetGuard(usage, () => new Date("2026-12-27T10:00:00Z"), undefined, "reflect");
    usage.rows = [row("memory_reflect", null)];
    expect(await guard.checkBeforeCall(base)).toEqual({ kind: "stop", reason: "unpriced_limit" });
  });
});

describe("GuardedRunner", () => {
  it("never exceeds the concurrency cap and admits nothing after a stop", async () => {
    const runner = new GuardedRunner(2);
    let inFlight = 0;
    let max = 0;
    let admitted = 0;
    const ok = async () => ({ kind: "ok", spendMicroUsd: 0 }) as const;
    const work = async () => {
      admitted++;
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    };
    await Promise.all(Array.from({ length: 6 }, () => runner.run(ok, work)));
    expect(max).toBe(2);
    expect(admitted).toBe(6);
    const stopped = await runner.run(async () => ({ kind: "stop", reason: "period_limit" }) as const, work);
    expect(stopped.ran).toBe(false);
    const after = await runner.run(ok, work);
    expect(after).toEqual({ ran: false, reason: "already_stopped" });
    expect(admitted).toBe(6);
  });

  it("rejects a non-positive size", () => {
    expect(() => new GuardedRunner(0)).toThrow();
  });
});