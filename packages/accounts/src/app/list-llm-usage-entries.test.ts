// Unit test for ListLlmUsageEntries (rule-testing rule 4 — faked
// ListUsageEntries port from @knowhow/llm-usage). See
// get-llm-usage-summary.test.ts's own JUDGMENT CALL note for why no
// per-wrapper CASL-rejection test exists here.

import { describe, expect, it, vi } from "vitest";

import { UsageEntriesLimitExceededError, type UsageEntryPage } from "@knowhow/llm-usage";

import { ListLlmUsageEntries } from "./list-llm-usage-entries.js";

const TENANT_A_PAGE: UsageEntryPage = {
  entries: [
    {
      id: "entry-1",
      provider: "bedrock",
      model: "claude",
      host: "bedrock.us-east-1.amazonaws.com",
      callSite: "layer1_prefix_fusion",
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: null,
      costUsd: 0.01,
      latencyMs: 250,
      status: "success",
      errorType: null,
      createdAt: "2026-08-01T00:00:00.000Z",
    },
  ],
  nextCursor: null,
};

describe("ListLlmUsageEntries.execute", () => {
  it("returns the port's result verbatim for an admin", async () => {
    const listUsageEntries = { execute: vi.fn(async () => TENANT_A_PAGE) };
    const useCase = new ListLlmUsageEntries({ listUsageEntries });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", limit: 50 }),
    ).resolves.toEqual(TENANT_A_PAGE);
    expect(listUsageEntries.execute).toHaveBeenCalledWith("tenant-a", {
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      filters: undefined,
      cursor: undefined,
      limit: 50,
    });
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const listUsageEntries = { execute: vi.fn(async () => TENANT_A_PAGE) };
    const useCase = new ListLlmUsageEntries({ listUsageEntries });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", limit: 50 }),
    ).resolves.toEqual(TENANT_A_PAGE);
  });

  it("passes filters and cursor through to the port unmodified", async () => {
    const listUsageEntries = { execute: vi.fn(async () => TENANT_A_PAGE) };
    const useCase = new ListLlmUsageEntries({ listUsageEntries });

    await useCase.execute({
      actingRole: "admin",
      tenantId: "tenant-a",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      filters: { provider: "bedrock", status: "error" },
      cursor: "cursor-1",
      limit: 25,
    });

    expect(listUsageEntries.execute).toHaveBeenCalledWith("tenant-a", {
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-08T00:00:00.000Z",
      filters: { provider: "bedrock", status: "error" },
      cursor: "cursor-1",
      limit: 25,
    });
  });

  it("propagates UsageEntriesLimitExceededError from the port unmapped — the HTTP layer maps it to 400 (Assumption A9)", async () => {
    const listUsageEntries = { execute: vi.fn(async () => Promise.reject(new UsageEntriesLimitExceededError(500))) };
    const useCase = new ListLlmUsageEntries({ listUsageEntries });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z", limit: 500 })).rejects.toBeInstanceOf(
      UsageEntriesLimitExceededError,
    );
  });
});
