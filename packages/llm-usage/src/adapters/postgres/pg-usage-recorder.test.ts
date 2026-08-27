// Unit coverage for PgUsageRecorder's cost-computation wiring (rule-testing
// rule 1) — a fake PgPool/PgPoolClient stands in for Postgres, returning
// canned `llm_pricing` rows so the SELECT -> selectEffectivePricing ->
// computeCostUsd -> INSERT wiring is exercised without a real DB. The real-DB
// proof (real inserted pricing rows, real effective-dated selection) lives
// in the one integration suite.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { UsageEntry } from "../../domain/usage-recorder.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgUsageRecorder } from "./pg-usage-recorder.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

interface FakePricingRow {
  provider: string;
  model: string;
  input_cost_per_1k: string;
  output_cost_per_1k: string;
  cached_input_cost_per_1k: string | null;
  effective_from: string;
}

function fakePoolReturning(pricingRows: FakePricingRow[]) {
  const inserted: unknown[][] = [];
  const pricingSelects: unknown[][] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("SELECT") && sql.includes("llm_pricing")) {
        pricingSelects.push(params ?? []);
        return { rows: pricingRows as never[] };
      }
      if (sql.includes("INSERT INTO llm_usage_log")) {
        inserted.push(params ?? []);
        return { rows: [] };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return { pool, inserted, pricingSelects };
}

const BASE_ENTRY: UsageEntry = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  provider: "bedrock",
  model: "claude-x",
  host: "us-east-1",
  callSite: "layer5_hyde",
  usage: { inputTokens: 1000, outputTokens: 1000 },
  latencyMs: 500,
  status: "success",
};

describe("PgUsageRecorder.record", () => {
  it("computes cost from the matching pricing row and inserts it alongside the usage row", async () => {
    const { pool, inserted } = fakePoolReturning([
      {
        provider: "bedrock",
        model: "claude-x",
        input_cost_per_1k: "0.003",
        output_cost_per_1k: "0.015",
        cached_input_cost_per_1k: null,
        effective_from: "2020-01-01T00:00:00.000Z",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await recorder.record(BASE_ENTRY);

    expect(inserted).toHaveLength(1);
    const [params] = inserted;
    // tenant_id, provider, model, host, call_site, input_tokens,
    // output_tokens, cached_input_tokens, cost_usd, latency_ms, status, error_type
    expect(params?.[0]).toBe(BASE_ENTRY.tenantId);
    expect(params?.[8]).toBeCloseTo(0.003 + 0.015, 10);
  });

  it("inserts a NULL cost when no pricing row covers the provider/model", async () => {
    const { pool, inserted } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await recorder.record(BASE_ENTRY);

    expect(inserted[0]?.[8]).toBeNull();
  });

  it("never throws for an unpriced call — the write still completes", async () => {
    const { pool } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await expect(recorder.record(BASE_ENTRY)).resolves.toBeUndefined();
  });

  it("propagates a tenant-resolution failure instead of writing", async () => {
    const { pool, inserted } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await expect(recorder.record(BASE_ENTRY)).rejects.toThrow(/offboarding/);
    expect(inserted).toEqual([]);
  });

  it("queries the pricing catalog with exactly the entry's provider and model, in that order", async () => {
    const { pool, pricingSelects } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await recorder.record(BASE_ENTRY);

    expect(pricingSelects).toEqual([[BASE_ENTRY.provider, BASE_ENTRY.model]]);
  });

  it("falls back to the input rate for cached tokens when cached_input_cost_per_1k is NULL", async () => {
    const { pool, inserted } = fakePoolReturning([
      {
        provider: "bedrock",
        model: "claude-x",
        input_cost_per_1k: "0.003",
        output_cost_per_1k: "0.000",
        cached_input_cost_per_1k: null,
        effective_from: "2020-01-01T00:00:00.000Z",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const entry: UsageEntry = {
      ...BASE_ENTRY,
      usage: { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 200 },
    };

    await recorder.record(entry);

    // With a NULL cached rate, ALL 1000 input tokens (cached + uncached) bill
    // at the single input rate: 1000/1000 * 0.003 = 0.003.
    expect(inserted[0]?.[8]).toBeCloseTo(0.003, 10);
  });

  it("uses the distinct cached_input_cost_per_1k rate for cached tokens when the catalog row has one", async () => {
    const { pool, inserted } = fakePoolReturning([
      {
        provider: "bedrock",
        model: "claude-x",
        input_cost_per_1k: "0.003",
        output_cost_per_1k: "0.000",
        cached_input_cost_per_1k: "0.001",
        effective_from: "2020-01-01T00:00:00.000Z",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const entry: UsageEntry = {
      ...BASE_ENTRY,
      usage: { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 200 },
    };

    await recorder.record(entry);

    // 800 uncached tokens @ 0.003 + 200 cached tokens @ the distinct 0.001
    // cached rate: 800/1000*0.003 + 200/1000*0.001 = 0.0024 + 0.0002 = 0.0026
    // — must differ from the 0.003 the NULL-fallback case above produces.
    expect(inserted[0]?.[8]).toBeCloseTo(0.0026, 10);
  });

  it("records the entry's cached input token count (not NULL) when cached tokens are present", async () => {
    const { pool, inserted } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const entry: UsageEntry = {
      ...BASE_ENTRY,
      usage: { inputTokens: 1000, outputTokens: 1000, cachedInputTokens: 250 },
    };

    await recorder.record(entry);

    expect(inserted[0]?.[7]).toBe(250);
  });

  it("records NULL (not undefined) for cached input tokens when the entry omits them", async () => {
    const { pool, inserted } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await recorder.record(BASE_ENTRY);

    expect(inserted[0]?.[7]).toBe(null);
  });

  it("records the entry's errorType (not NULL) when the call failed with one", async () => {
    const { pool, inserted } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const entry: UsageEntry = {
      ...BASE_ENTRY,
      status: "error",
      errorType: "timeout",
    };

    await recorder.record(entry);

    expect(inserted[0]?.[11]).toBe("timeout");
  });

  it("records NULL (not undefined) for errorType on a successful call", async () => {
    const { pool, inserted } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const recorder = new PgUsageRecorder({ default: pool }, tenantResolver);

    await recorder.record(BASE_ENTRY);

    expect(inserted[0]?.[11]).toBe(null);
  });
});
