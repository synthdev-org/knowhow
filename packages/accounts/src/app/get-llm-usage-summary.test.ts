// Unit test for GetLlmUsageSummary (rule-testing rule 4 — faked
// GetUsageSummary port from @knowhow/llm-usage). spec-llm-usage-
// dashboard.md Decision 2: `read, "LlmUsage"` is granted to BOTH roles
// unconditionally — mirrors get-connector-health.test.ts's own structure.

import { describe, expect, it, vi } from "vitest";

import type { UsageSummaryRow } from "@knowhow/llm-usage";

import { GetLlmUsageSummary } from "./get-llm-usage-summary.js";

const TENANT_A_ROWS: UsageSummaryRow[] = [
  { groupKey: "2026-08-01", inputTokens: 1000, outputTokens: 500, costUsd: 0.12, callCount: 10, errorCount: 1 },
];

describe("GetLlmUsageSummary.execute", () => {
  it("returns the port's result verbatim for an admin", async () => {
    const getUsageSummary = { execute: vi.fn(async () => TENANT_A_ROWS) };
    const useCase = new GetLlmUsageSummary({ getUsageSummary });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", groupBy: "day" }),
    ).resolves.toEqual(TENANT_A_ROWS);
    expect(getUsageSummary.execute).toHaveBeenCalledWith("tenant-a", {
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      groupBy: "day",
    });
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const getUsageSummary = { execute: vi.fn(async () => TENANT_A_ROWS) };
    const useCase = new GetLlmUsageSummary({ getUsageSummary });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", groupBy: "day" }),
    ).resolves.toEqual(TENANT_A_ROWS);
  });

  it("passes only the calling tenant's id through to the port — a session for tenant A never surfaces tenant B's data", async () => {
    const byTenant: Record<string, UsageSummaryRow[]> = {
      "tenant-a": TENANT_A_ROWS,
      "tenant-b": [{ groupKey: "2026-08-01", inputTokens: 5, outputTokens: 5, costUsd: 0.01, callCount: 1, errorCount: 0 }],
    };
    const getUsageSummary = { execute: vi.fn(async (tenantId: string) => byTenant[tenantId] ?? []) };
    const useCase = new GetLlmUsageSummary({ getUsageSummary });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", groupBy: "day" });

    expect(result).toEqual(TENANT_A_ROWS);
    expect(getUsageSummary.execute).toHaveBeenCalledTimes(1);
    expect(getUsageSummary.execute).toHaveBeenCalledWith("tenant-a", expect.anything());
  });

  // JUDGMENT CALL (same as get-license-status.test.ts's own note): `read,
  // "LlmUsage"` is granted to BOTH real `Role` values unconditionally
  // (spec-llm-usage-dashboard.md Decision 2), so there is no role that both
  // type-checks and fails this gate — the "assertCan is genuinely wired"
  // proof lives at domain/authorization.test.ts's full role/action/subject
  // table instead (rule-testing rule 9 — cheapest layer that can express it),
  // which would fail loudly if `can("read", "LlmUsage")` were ever dropped.
});
