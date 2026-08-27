import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { UsageRangeExceededError, type TotalCostResult, type UsageQuery } from "../domain/usage-query.js";
import { GetTotalCost } from "./get-total-cost.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeUsageQuery(total: TotalCostResult): UsageQuery {
  return {
    summarize: vi.fn(async () => []),
    totalCost: vi.fn(async () => total),
    listEntries: vi.fn(async () => ({ entries: [], nextCursor: null })),
  };
}

describe("GetTotalCost", () => {
  it("resolves the tenant then delegates to the UsageQuery port", async () => {
    const total: TotalCostResult = {
      totalCostUsd: 1.23,
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      callCount: 4,
    };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: "acme-dedicated" });
    const usageQuery = fakeUsageQuery(total);
    const useCase = new GetTotalCost(tenantResolver, usageQuery);

    const result = await useCase.execute("11111111-1111-1111-1111-111111111111", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });

    expect(result).toEqual(total);
    expect(usageQuery.totalCost).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });
  });

  it("surfaces totalCostUsd: null rather than treating an unpriced group as zero", async () => {
    const total: TotalCostResult = {
      totalCostUsd: null,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      callCount: 1,
    };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery(total);
    const useCase = new GetTotalCost(tenantResolver, usageQuery);

    const result = await useCase.execute("22222222-2222-2222-2222-222222222222", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });

    expect(result.totalCostUsd).toBeNull();
  });

  it("throws and never queries usage when the tenant is not found", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "not_found" });
    const usageQuery = fakeUsageQuery({
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    });
    const useCase = new GetTotalCost(tenantResolver, usageQuery);

    await expect(
      useCase.execute("33333333-3333-3333-3333-333333333333", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
      }),
    ).rejects.toThrow(/not_found/);
    expect(usageQuery.totalCost).not.toHaveBeenCalled();
  });

  it("rejects a range spanning more than 90 days with UsageRangeExceededError, without resolving the tenant or querying (code-review finding — the port must enforce Decision 4's cap itself, not rely solely on the HTTP layer)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    });
    const useCase = new GetTotalCost(tenantResolver, usageQuery);

    await expect(
      useCase.execute("44444444-4444-4444-4444-444444444444", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-04-15T00:00:00.000Z",
      }),
    ).rejects.toThrow(UsageRangeExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.totalCost).not.toHaveBeenCalled();
  });
});
