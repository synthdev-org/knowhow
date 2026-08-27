// Unit coverage for ListUsageEntries (rule-testing rule 1), mirroring
// get-usage-summary.test.ts's exact pattern: a faked TenantResolver + faked
// UsageQuery port (rule-testing rule 4 — fakes only at ports).

import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { UsageEntriesLimitExceededError, UsageRangeExceededError } from "../domain/usage-query.js";
import type { UsageEntryPage, UsageQuery } from "../domain/usage-query.js";
import { ListUsageEntries } from "./list-usage-entries.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeUsageQuery(page: UsageEntryPage): UsageQuery {
  return {
    summarize: vi.fn(async () => []),
    totalCost: vi.fn(async () => ({
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    })),
    listEntries: vi.fn(async () => page),
  };
}

describe("ListUsageEntries", () => {
  it("resolves the tenant then delegates to the UsageQuery port", async () => {
    const page: UsageEntryPage = {
      entries: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          provider: "lm-studio",
          model: "local-model",
          host: "http://localhost:1234",
          callSite: "layer1_prefix_fusion",
          inputTokens: 100,
          outputTokens: 50,
          cachedInputTokens: null,
          costUsd: 0.001,
          latencyMs: 120,
          status: "success",
          errorType: null,
          createdAt: "2026-01-15T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery(page);
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    const opts = {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      limit: 50,
    };
    const result = await useCase.execute("22222222-2222-2222-2222-222222222222", opts);

    expect(result).toEqual(page);
    expect(usageQuery.listEntries).toHaveBeenCalledWith("22222222-2222-2222-2222-222222222222", opts);
  });

  it("throws and never queries usage when the tenant is offboarding", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("33333333-3333-3333-3333-333333333333", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 50,
      }),
    ).rejects.toThrow(/offboarding/);
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects a limit greater than 50 with UsageEntriesLimitExceededError, without resolving the tenant or querying (Assumption A9)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("44444444-4444-4444-4444-444444444444", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 51,
      }),
    ).rejects.toThrow(UsageEntriesLimitExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects a limit of 0 with UsageEntriesLimitExceededError, without resolving the tenant or querying (code-review finding — the port must reject a non-positive limit itself, not rely solely on the HTTP layer's regex)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("66666666-6666-6666-6666-666666666666", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 0,
      }),
    ).rejects.toThrow(UsageEntriesLimitExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects a negative limit with UsageEntriesLimitExceededError, without resolving the tenant or querying", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("77777777-7777-7777-7777-777777777777", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: -5,
      }),
    ).rejects.toThrow(UsageEntriesLimitExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects a non-finite limit (NaN) with UsageEntriesLimitExceededError, without resolving the tenant or querying (code-review finding — raw > / < comparisons against NaN are both false, so the guard must check finiteness explicitly, matching assertValidUsageRange's own Number.isFinite pattern)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: Number.NaN,
      }),
    ).rejects.toThrow(UsageEntriesLimitExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects a finite but non-integer limit (2.5) with UsageEntriesLimitExceededError, without resolving the tenant or querying (code-review finding — a fractional limit is in-range and finite, so it previously sailed through to the SQL LIMIT parameter uncaught)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 2.5,
      }),
    ).rejects.toThrow(UsageEntriesLimitExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects a range spanning more than 90 days with UsageRangeExceededError, without resolving the tenant or querying (code-review finding — the port must enforce Decision 4's cap itself, not rely solely on the HTTP layer)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("88888888-8888-8888-8888-888888888888", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-04-15T00:00:00.000Z",
        limit: 50,
      }),
    ).rejects.toThrow(UsageRangeExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
    expect(usageQuery.listEntries).not.toHaveBeenCalled();
  });

  it("rejects an inverted range (to before from) with UsageRangeExceededError", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("99999999-9999-9999-9999-999999999999", {
        from: "2026-02-01T00:00:00.000Z",
        to: "2026-01-01T00:00:00.000Z",
        limit: 50,
      }),
    ).rejects.toThrow(UsageRangeExceededError);
    expect(tenantResolver.resolve).not.toHaveBeenCalled();
  });

  it("accepts a limit of exactly 50 (the boundary is inclusive)", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = fakeUsageQuery({ entries: [], nextCursor: null });
    const useCase = new ListUsageEntries(tenantResolver, usageQuery);

    await expect(
      useCase.execute("55555555-5555-5555-5555-555555555555", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 50,
      }),
    ).resolves.toEqual({ entries: [], nextCursor: null });
    expect(usageQuery.listEntries).toHaveBeenCalledTimes(1);
  });
});
