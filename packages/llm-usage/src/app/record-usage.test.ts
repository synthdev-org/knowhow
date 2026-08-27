// Unit majority for llm-usage/'s RecordUsage (docs/plans/plan-phase-1.md
// "2. llm-usage/" Tests: "RecordUsage against a faked UsageRecorder + faked
// TenantResolver"). Fakes at the port boundary only (rule-testing rule 4) —
// never a real Postgres connection.

import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { UsageEntry, UsageRecorder } from "../domain/usage-recorder.js";
import { RecordUsage, type RecordUsageInput } from "./record-usage.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeUsageRecorder(): UsageRecorder & { recorded: UsageEntry[] } {
  const recorded: UsageEntry[] = [];
  return {
    recorded,
    record: async (entry) => {
      recorded.push(entry);
    },
  };
}

const BASE_INPUT: RecordUsageInput = {
  provider: "lm-studio",
  model: "local-model",
  host: "http://localhost:1234",
  callSite: "layer1_prefix_fusion",
  usage: { inputTokens: 100, outputTokens: 50 },
  latencyMs: 250,
  status: "success",
};

describe("RecordUsage", () => {
  it("resolves the tenant first, then records the entry with tenantId injected", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageRecorder = fakeUsageRecorder();
    const useCase = new RecordUsage(tenantResolver, usageRecorder);

    await useCase.execute("11111111-1111-1111-1111-111111111111", BASE_INPUT);

    expect(tenantResolver.resolve).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111");
    expect(usageRecorder.recorded).toEqual([
      { ...BASE_INPUT, tenantId: "11111111-1111-1111-1111-111111111111" },
    ]);
  });

  it("throws and never calls the recorder when the tenant is suspended", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "suspended" });
    const usageRecorder = fakeUsageRecorder();
    const useCase = new RecordUsage(tenantResolver, usageRecorder);

    await expect(
      useCase.execute("22222222-2222-2222-2222-222222222222", BASE_INPUT),
    ).rejects.toThrow(/suspended/);
    expect(usageRecorder.recorded).toEqual([]);
  });

  it("throws and never calls the recorder when the tenant is not found", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "not_found" });
    const usageRecorder = fakeUsageRecorder();
    const useCase = new RecordUsage(tenantResolver, usageRecorder);

    await expect(
      useCase.execute("33333333-3333-3333-3333-333333333333", BASE_INPUT),
    ).rejects.toThrow(/not_found/);
    expect(usageRecorder.recorded).toEqual([]);
  });

  it("propagates a failure thrown by the recorder rather than swallowing it", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageRecorder: UsageRecorder = {
      record: async () => {
        throw new Error("db unreachable");
      },
    };
    const useCase = new RecordUsage(tenantResolver, usageRecorder);

    await expect(
      useCase.execute("44444444-4444-4444-4444-444444444444", BASE_INPUT),
    ).rejects.toThrow("db unreachable");
  });

  it("records a failed generation call as status='error' with its errorType, not dropped", async () => {
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageRecorder = fakeUsageRecorder();
    const useCase = new RecordUsage(tenantResolver, usageRecorder);

    const failedInput: RecordUsageInput = {
      ...BASE_INPUT,
      status: "error",
      errorType: "timeout",
      usage: { inputTokens: 10, outputTokens: 0 },
    };

    await useCase.execute("55555555-5555-5555-5555-555555555555", failedInput);

    expect(usageRecorder.recorded).toEqual([
      { ...failedInput, tenantId: "55555555-5555-5555-5555-555555555555" },
    ]);
  });
});
