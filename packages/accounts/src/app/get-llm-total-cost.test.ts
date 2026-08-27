// Unit test for GetLlmTotalCost (rule-testing rule 4 — faked GetTotalCost
// port from @knowhow/llm-usage). See get-llm-usage-summary.test.ts's own
// JUDGMENT CALL note for why no per-wrapper CASL-rejection test exists here
// (read, "LlmUsage" is unconditional for both roles).

import { describe, expect, it, vi } from "vitest";

import type { TotalCostResult } from "@knowhow/llm-usage";

import { GetLlmTotalCost } from "./get-llm-total-cost.js";

const TENANT_A_RESULT: TotalCostResult = { totalCostUsd: 12.34, totalInputTokens: 10_000, totalOutputTokens: 5_000, callCount: 42 };

describe("GetLlmTotalCost.execute", () => {
  it("returns the port's result verbatim for an admin", async () => {
    const getTotalCost = { execute: vi.fn(async () => TENANT_A_RESULT) };
    const useCase = new GetLlmTotalCost({ getTotalCost });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" })).resolves.toEqual(TENANT_A_RESULT);
    expect(getTotalCost.execute).toHaveBeenCalledWith("tenant-a", { from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" });
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const getTotalCost = { execute: vi.fn(async () => TENANT_A_RESULT) };
    const useCase = new GetLlmTotalCost({ getTotalCost });

    await expect(useCase.execute({ actingRole: "member", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" })).resolves.toEqual(TENANT_A_RESULT);
  });

  it("passes only the calling tenant's id through to the port", async () => {
    const byTenant: Record<string, TotalCostResult> = {
      "tenant-a": TENANT_A_RESULT,
      "tenant-b": { totalCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, callCount: 0 },
    };
    const getTotalCost = { execute: vi.fn(async (tenantId: string) => byTenant[tenantId]) };
    const useCase = new GetLlmTotalCost({ getTotalCost });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" });

    expect(result).toEqual(TENANT_A_RESULT);
    expect(getTotalCost.execute).toHaveBeenCalledTimes(1);
    expect(getTotalCost.execute).toHaveBeenCalledWith("tenant-a", expect.anything());
  });
});
