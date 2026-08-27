import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { UsageRangeExceededError, type UsageQuery, type UsageSummaryRow } from "../domain/usage-query.js";
import { GetUsageSummary } from "./get-usage-summary.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeUsageQuery(rows: UsageSummaryRow[]): UsageQuery {
  return {
    summarize: vi.fn(async () => rows),
    totalCost: vi.fn(async () => ({
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    })),
    listEntries: vi.fn(async () => ({ entries: [], nextCursor: null })),
  };
}

describe("GetUsageSummary", () => {
  it("resolves the tenant then delegates to the UsageQuery port", async () => {
    const rows: UsageSummaryRow[] = [
      {
        groupKey: "layer1_prefix_fusion",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.001,
        callCount: 2,
        errorCount: 0,
      },
    ];
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery(rows);
    const useCase = new GetUsageSummary(tenantResolver, usageQuery);

    const result = await useCase.execute("11111111-1111-1111-1111-111111111111", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "call_site",
    });

    expect(result).toEqual(rows);
    expect(usageQuery.summarize).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "call_site",
    });
  });

  it("throws and never queries usage when the tenant is offboarding", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const usageQuery = fakeUsageQuery([]);
    const useCase = new GetUsageSummary(tenantResolver, usageQuery);

    await expect(
      useCase.execute("22222222-2222-2222-2222-222222222222", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        groupBy: "provider",
      }),
    ).rejects.toThrow(/offboarding/);
    expect(usageQuery.summarize).not.toHaveBeenCalled();
  });

  it("rejects a range spanning more than 90 days with UsageRangeExceededError, without resolving the tenant or querying (code-review finding — the port must enforce Decision 4's cap itself, not rely solely on the HTTP layer)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery([]);
    const useCase = new GetUsageSummary(tenantResolver, usageQuery);

    await expect(
      useCase.execute("33333333-3333-3333-3333-333333333333", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-04-15T00:00:00.000Z",
        groupBy: "day",
      }),
    ).rejects.toThrow(UsageRangeExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.summarize).not.toHaveBeenCalled();
  });
});
