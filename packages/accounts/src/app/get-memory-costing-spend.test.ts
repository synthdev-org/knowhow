import { BudgetGuard, type UsageSummaryRow } from "@knowhow/llm-usage";
import { describe, expect, it, vi } from "vitest";

import { GetMemoryCostingSpend } from "./get-memory-costing-spend.js";
import { view } from "./memory-costing-fixtures.test-util.js";

const row = (groupKey: string, costUsd: number | null): UsageSummaryRow => ({ groupKey, inputTokens: 10, outputTokens: 5, costUsd, callCount: 2, errorCount: 0 });
const now = () => new Date("2026-12-27T10:00:00Z");

function setup(rows: UsageSummaryRow[], over = {}) {
  const usageSummary = { execute: vi.fn(async () => rows) };
  const memoryCostingAdmin = { get: vi.fn(async () => view({ lastRunAt: "2026-12-26T00:00:00Z", lastStopReason: "period_limit", lastRunNotesProcessed: 7, ...over })) };
  const onUnpriced = vi.fn();
  return { usageSummary, onUnpriced, uc: new GetMemoryCostingSpend({ memoryCostingAdmin, usageSummary, now, onUnpriced }) };
}

describe("GetMemoryCostingSpend", () => {
  it("sums only observations call sites over the monthly period and carries last-run fields", async () => {
    const { uc, usageSummary, onUnpriced } = setup([row("observations_grouping", 0.5), row("observations_belief", 0.25), row("layer2_hyde", 99)]);
    const out = await uc.execute({ actingRole: "member", tenantId: "t-a" });
    expect(onUnpriced).not.toHaveBeenCalled();
    expect(usageSummary.execute).toHaveBeenCalledWith("t-a", { from: "2026-12-01T00:00:00.000Z", to: "2026-12-27T10:00:00.000Z", groupBy: "call_site" });
    expect(out).toMatchObject({ spendUsd: 0.75, unpriced: false, callCount: 4, inputTokens: 20, outputTokens: 10, lastStopReason: "period_limit", lastRunNotesProcessed: 7 });
  });

  it("shows unpriced, not zero, when a cost is NULL", async () => {
    const { uc, onUnpriced } = setup([row("observations_grouping", null)]);
    expect(await uc.execute({ actingRole: "admin", tenantId: "t-a" })).toMatchObject({ unpriced: true });
    expect(onUnpriced).toHaveBeenCalledTimes(1);
  });

  it("uses the UTC day for a daily period", async () => {
    const { uc } = setup([], { period: "daily" });
    expect((await uc.execute({ actingRole: "admin", tenantId: "t-a" })).periodStart).toBe("2026-12-27T00:00:00.000Z");
  });

  it("shows the same spend and unpriced state the budget guard enforces, over the same rows", async () => {
    const cases: UsageSummaryRow[][] = [
      [row("observations_grouping", 0.5), row("observations_belief", 0.25), row("layer2_hyde", 99)],
      [row("observations_grouping", null), row("observations_belief", 0.4)],
      [{ ...row("observations_grouping", null), callCount: 0 }, row("observations_belief", 0.1)],
      [],
    ];
    for (const rows of cases) {
      const { uc } = setup(rows);
      const shown = await uc.execute({ actingRole: "admin", tenantId: "t-a" });
      const guard = new BudgetGuard({ summarize: async () => rows }, now);
      const d = await guard.checkBeforeCall({ tenantId: "t-a", limitMicroUsd: Number.MAX_SAFE_INTEGER, period: "monthly", perRunTokenCap: null, runTokensSoFar: 0 });
      if (shown.unpriced) expect(d).toEqual({ kind: "stop", reason: "unpriced_limit" });
      else expect(d).toEqual({ kind: "ok", spendMicroUsd: Math.round(shown.spendUsd * 1_000_000) });
    }
  });
});
