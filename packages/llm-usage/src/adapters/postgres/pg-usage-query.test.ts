// Unit coverage for PgUsageQuery's row-mapping/aggregation wiring
// (rule-testing rule 1) — a fake PgPool/PgPoolClient stands in for Postgres,
// returning canned aggregate rows so the numeric-string -> number mapping and
// the null-cost propagation are exercised without a real DB.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { MalformedCursorError } from "../../domain/usage-query.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgUsageQuery } from "./pg-usage-query.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

function fakePoolReturning(rows: unknown[]) {
  const queries: string[] = [];
  const params: unknown[][] = [];
  const client: PgPoolClient = {
    query: async (sql: string, values?: unknown[]) => {
      queries.push(sql);
      params.push(values ?? []);
      if (sql.includes("SELECT")) {
        return { rows: rows as never[] };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return { pool, queries, params };
}

describe("PgUsageQuery.summarize", () => {
  it("maps numeric-string aggregate columns to numbers and preserves a priced cost", async () => {
    const { pool, queries } = fakePoolReturning([
      {
        group_key: "layer1_prefix_fusion",
        input_tokens: "1000",
        output_tokens: "500",
        cost_usd: "0.012000",
        call_count: "3",
        error_count: "0",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const rows = await query.summarize("11111111-1111-1111-1111-111111111111", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "call_site",
    });

    expect(rows).toEqual([
      {
        groupKey: "layer1_prefix_fusion",
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0.012,
        callCount: 3,
        errorCount: 0,
      },
    ]);
    // queries[0] = BEGIN, queries[1] = SET LOCAL app.tenant_id, queries[2] = the actual SELECT.
    expect(queries[2]).toContain("call_site");
  });

  it("selects the day-truncation expression when grouping by day", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.summarize("22222222-2222-2222-2222-222222222222", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "day",
    });

    expect(queries[2]).toContain("date_trunc('day', created_at AT TIME ZONE 'UTC')");
  });

  it("selects the bare `provider` column when grouping by provider", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.summarize("77777777-7777-7777-7777-777777777777", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "provider",
    });

    // Asserts the exact SELECT/GROUP BY column, not merely that a query ran —
    // an empty groupExpr would still produce syntactically-present "AS
    // group_key" / "GROUP BY" text, so match the column name itself directly.
    expect(queries[2]).toMatch(/provider AS group_key/);
    expect(queries[2]).toMatch(/GROUP BY\s+provider\s*$/);
  });

  it("selects the bare `model` column when grouping by model", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.summarize("88888888-8888-8888-8888-888888888888", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "model",
    });

    expect(queries[2]).toMatch(/model AS group_key/);
    expect(queries[2]).toMatch(/GROUP BY\s+model\s*$/);
  });

  it("sends exactly [tenantID, from, to] as the query parameters, in that order", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.summarize("99999999-9999-9999-9999-999999999999", {
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-04-01T00:00:00.000Z",
      groupBy: "provider",
    });

    // params[2] is the SELECT's own parameter list (params[0] = BEGIN's
    // (none), params[1] = SET LOCAL app.tenant_id's [tenantID]).
    expect(params[2]).toEqual([
      "99999999-9999-9999-9999-999999999999",
      "2026-03-01T00:00:00.000Z",
      "2026-04-01T00:00:00.000Z",
    ]);
  });

  it("surfaces costUsd: null (never zero) when the group contains an unpriced call", async () => {
    const { pool } = fakePoolReturning([
      {
        group_key: "bedrock",
        input_tokens: "100",
        output_tokens: "50",
        cost_usd: null,
        call_count: "1",
        error_count: "0",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const rows = await query.summarize("33333333-3333-3333-3333-333333333333", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      groupBy: "provider",
    });

    expect(rows[0]?.costUsd).toBeNull();
  });

  it("propagates a tenant-resolution failure instead of querying", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "not_found" });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await expect(
      query.summarize("44444444-4444-4444-4444-444444444444", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        groupBy: "model",
      }),
    ).rejects.toThrow(/not_found/);
    expect(queries).toEqual([]);
  });
});

describe("PgUsageQuery.totalCost", () => {
  it("maps the aggregate row to a TotalCostResult", async () => {
    const { pool } = fakePoolReturning([
      {
        total_cost_usd: "5.500000",
        total_input_tokens: "2000",
        total_output_tokens: "1000",
        call_count: "10",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const result = await query.totalCost("55555555-5555-5555-5555-555555555555", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });

    expect(result).toEqual({
      totalCostUsd: 5.5,
      totalInputTokens: 2000,
      totalOutputTokens: 1000,
      callCount: 10,
    });
  });

  it("returns zeroed totals with a null cost when the range has no calls at all", async () => {
    const { pool } = fakePoolReturning([
      {
        total_cost_usd: null,
        total_input_tokens: null,
        total_output_tokens: null,
        call_count: "0",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const result = await query.totalCost("66666666-6666-6666-6666-666666666666", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });

    expect(result).toEqual({
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    });
  });

  // COUNT(*) always yields exactly one aggregate row even with zero matching
  // rows, so `rows[0]` should never actually be `undefined` against a real
  // Postgres — but the code defends against it with `row?.` / `row === undefined`.
  // This proves that defense fails safe (returns zeroed totals) rather than
  // throwing when the driver contract is violated, and pins the exact
  // short-circuit path (`row === undefined`, not just `row?.x === null`).
  it("fails safe with zeroed totals and a null cost, instead of throwing, when the driver returns no row at all", async () => {
    const { pool } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const result = await query.totalCost("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });

    expect(result).toEqual({
      totalCostUsd: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      callCount: 0,
    });
  });

  it("sends exactly [tenantID, from, to] as the query parameters, in that order", async () => {
    const { pool, params } = fakePoolReturning([
      {
        total_cost_usd: "1.000000",
        total_input_tokens: "10",
        total_output_tokens: "5",
        call_count: "1",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.totalCost("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", {
      from: "2026-05-01T00:00:00.000Z",
      to: "2026-06-01T00:00:00.000Z",
    });

    // params[2] is the SELECT's own parameter list (params[0] = BEGIN's
    // (none), params[1] = SET LOCAL app.tenant_id's [tenantID]).
    expect(params[2]).toEqual([
      "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      "2026-05-01T00:00:00.000Z",
      "2026-06-01T00:00:00.000Z",
    ]);
  });
});

describe("PgUsageQuery.listEntries", () => {
  const ENTRY_ROW = {
    id: "11111111-1111-1111-1111-111111111111",
    provider: "lm-studio",
    model: "local-model",
    host: "http://localhost:1234",
    call_site: "layer1_prefix_fusion",
    input_tokens: "100",
    output_tokens: "50",
    cached_input_tokens: null,
    cost_usd: null,
    latency_ms: "120",
    status: "success",
    error_type: null,
    created_at: "2026-01-15T00:00:00.000Z",
  };

  it("maps a raw llm_usage_log row to a UsageLogEntry, preserving null cachedInputTokens/costUsd/errorType", async () => {
    const { pool } = fakePoolReturning([ENTRY_ROW]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const page = await query.listEntries("11111111-1111-1111-1111-111111111111", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      limit: 50,
    });

    expect(page).toEqual({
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
          costUsd: null,
          latencyMs: 120,
          status: "success",
          errorType: null,
          createdAt: "2026-01-15T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
  });

  it("preserves a non-null cachedInputTokens/costUsd/errorType on an error row", async () => {
    const { pool } = fakePoolReturning([
      {
        ...ENTRY_ROW,
        cached_input_tokens: "10",
        cost_usd: "0.001200",
        status: "error",
        error_type: "timeout",
      },
    ]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const page = await query.listEntries("22222222-2222-2222-2222-222222222222", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      limit: 50,
    });

    expect(page.entries[0]).toMatchObject({
      cachedInputTokens: 10,
      costUsd: 0.0012,
      status: "error",
      errorType: "timeout",
    });
  });

  it("returns a well-formed empty UsageEntryPage (nextCursor: null) when no rows match the filters", async () => {
    const { pool } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const page = await query.listEntries("33333333-3333-3333-3333-333333333333", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { provider: "bedrock", model: "claude", callSite: "layer5_hyde", status: "error" },
      limit: 50,
    });

    expect(page).toEqual({ entries: [], nextCursor: null });
  });

  it("sends filters/cursor/limit+1 as query parameters, defaulting omitted filters and an absent cursor to null", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.listEntries("44444444-4444-4444-4444-444444444444", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      limit: 25,
    });

    // params[2] is the SELECT's own parameter list (params[0] = BEGIN's
    // (none), params[1] = SET LOCAL app.tenant_id's [tenantID]).
    expect(params[2]).toEqual([
      "44444444-4444-4444-4444-444444444444",
      "2026-01-01T00:00:00.000Z",
      "2026-02-01T00:00:00.000Z",
      null,
      null,
      null,
      null,
      null,
      null,
      26,
    ]);
  });

  it("sends every filter and the decoded cursor as query parameters when all are supplied", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "2026-01-10T00:00:00.000Z", id: "99999999-9999-9999-9999-999999999999" }),
      "utf8",
    ).toString("base64");

    await query.listEntries("55555555-5555-5555-5555-555555555555", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { provider: "bedrock", model: "claude-3", callSite: "layer2_propositions", status: "error" },
      cursor,
      limit: 10,
    });

    expect(params[2]).toEqual([
      "55555555-5555-5555-5555-555555555555",
      "2026-01-01T00:00:00.000Z",
      "2026-02-01T00:00:00.000Z",
      "bedrock",
      "claude-3",
      "layer2_propositions",
      "error",
      "2026-01-10T00:00:00.000Z",
      "99999999-9999-9999-9999-999999999999",
      11,
    ]);
  });

  // plan-audit finding (minor, iteration 2): the combined-filter test above
  // proves every filter is wired together, but WP1's own Tests subsection
  // asks for "each filter applied individually" at the unit level too — a
  // fake pool can't execute real SQL (that's what the real-Postgres
  // integration suite proves), but it CAN prove each filter alone reaches
  // the query as the correct parameter and doesn't leak the others as
  // stray non-null values, which is exactly the wiring bug an individual
  // filter is most likely to have (e.g. a copy-paste swap between two
  // filter branches).
  it("sends only the provider filter as non-null when it is the only filter supplied", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.listEntries("77777777-7777-7777-7777-777777777777", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { provider: "bedrock" },
      limit: 10,
    });

    expect(params[2]).toEqual(["77777777-7777-7777-7777-777777777777", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", "bedrock", null, null, null, null, null, 11]);
  });

  it("sends only the model filter as non-null when it is the only filter supplied", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.listEntries("88888888-8888-8888-8888-888888888888", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { model: "claude-3" },
      limit: 10,
    });

    expect(params[2]).toEqual(["88888888-8888-8888-8888-888888888888", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", null, "claude-3", null, null, null, null, 11]);
  });

  it("sends only the callSite filter as non-null when it is the only filter supplied", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.listEntries("99999999-8888-7777-6666-555555555555", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { callSite: "layer5_hyde" },
      limit: 10,
    });

    expect(params[2]).toEqual(["99999999-8888-7777-6666-555555555555", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", null, null, "layer5_hyde", null, null, null, 11]);
  });

  it("sends only the status filter as non-null when it is the only filter supplied", async () => {
    const { pool, params } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await query.listEntries("11111111-2222-3333-4444-666666666666", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { status: "error" },
      limit: 10,
    });

    expect(params[2]).toEqual(["11111111-2222-3333-4444-666666666666", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", null, null, null, "error", null, null, 11]);
  });

  it("rejects a malformed cursor with MalformedCursorError instead of an uncaught JSON.parse SyntaxError (code-review finding)", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await expect(
      query.listEntries("77777777-7777-7777-7777-777777777777", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        cursor: "not-valid-base64-json!!!",
        limit: 50,
      }),
    ).rejects.toThrow(MalformedCursorError);
    expect(queries.some((q) => q.includes("FROM llm_usage_log"))).toBe(false);
  });

  it("propagates a tenant-resolution failure instead of querying", async () => {
    const { pool, queries } = fakePoolReturning([]);
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "not_found" });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    await expect(
      query.listEntries("66666666-6666-6666-6666-666666666666", {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 50,
      }),
    ).rejects.toThrow(/not_found/);
    expect(queries).toEqual([]);
  });

  // Behaviorally-accurate fake store: unlike fakePoolReturning (canned rows
  // regardless of params), this one actually applies the range/filter/cursor
  // WHERE clauses and the ORDER BY/LIMIT its real SQL text expresses, so
  // sequential calls threading `nextCursor` genuinely exercise the
  // overfetch-by-limit+1/trim/mint-cursor cycle end-to-end rather than
  // re-asserting canned output.
  interface FakeRow {
    id: string;
    provider: string;
    model: string;
    host: string;
    call_site: string;
    input_tokens: string;
    output_tokens: string;
    cached_input_tokens: string | null;
    cost_usd: string | null;
    latency_ms: string;
    status: string;
    error_type: string | null;
    created_at: string;
  }

  function fakePoolWithDataset(rows: FakeRow[]) {
    const client: PgPoolClient = {
      query: async (sql: string, values?: unknown[]) => {
        if (!sql.includes("SELECT") || !sql.includes("FROM llm_usage_log")) {
          return { rows: [] };
        }
        const [
          ,
          from,
          to,
          provider,
          model,
          callSite,
          status,
          cursorCreatedAt,
          cursorId,
          limitPlusOne,
        ] = values as [string, string, string, string | null, string | null, string | null, string | null, string | null, string | null, number];

        let filtered = rows.filter((r) => r.created_at >= from && r.created_at < to);
        if (provider !== null) filtered = filtered.filter((r) => r.provider === provider);
        if (model !== null) filtered = filtered.filter((r) => r.model === model);
        if (callSite !== null) filtered = filtered.filter((r) => r.call_site === callSite);
        if (status !== null) filtered = filtered.filter((r) => r.status === status);

        filtered = [...filtered].sort((a, b) => {
          if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
          return a.id < b.id ? 1 : -1;
        });

        if (cursorCreatedAt !== null && cursorId !== null) {
          filtered = filtered.filter((r) => {
            if (r.created_at !== cursorCreatedAt) return r.created_at < cursorCreatedAt;
            return r.id < cursorId;
          });
        }

        return { rows: filtered.slice(0, limitPlusOne) as never[] };
      },
      release: () => {},
    };
    const pool: PgPool = { connect: async () => client };
    return pool;
  }

  function fakeDatasetRow(id: string, createdAt: string, overrides: Partial<FakeRow> = {}): FakeRow {
    return {
      id,
      provider: "lm-studio",
      model: "local-model",
      host: "http://localhost:1234",
      call_site: "layer1_prefix_fusion",
      input_tokens: "10",
      output_tokens: "5",
      cached_input_tokens: null,
      cost_usd: null,
      latency_ms: "100",
      status: "success",
      error_type: null,
      created_at: createdAt,
      ...overrides,
    };
  }

  it("cursor pagination returns every row exactly once, in descending order, with no duplicates or gaps across page boundaries", async () => {
    const dataset: FakeRow[] = [
      fakeDatasetRow("aaaaaaaa-0000-0000-0000-000000000001", "2026-01-01T00:00:00.000Z"),
      fakeDatasetRow("aaaaaaaa-0000-0000-0000-000000000002", "2026-01-02T00:00:00.000Z"),
      fakeDatasetRow("aaaaaaaa-0000-0000-0000-000000000003", "2026-01-03T00:00:00.000Z"),
      fakeDatasetRow("aaaaaaaa-0000-0000-0000-000000000004", "2026-01-04T00:00:00.000Z"),
      fakeDatasetRow("aaaaaaaa-0000-0000-0000-000000000005", "2026-01-05T00:00:00.000Z"),
    ];
    const pool = fakePoolWithDataset(dataset);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const opts = { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", limit: 2 };

    const page1 = await query.listEntries("77777777-7777-7777-7777-777777777777", opts);
    expect(page1.entries.map((e) => e.id)).toEqual([
      "aaaaaaaa-0000-0000-0000-000000000005",
      "aaaaaaaa-0000-0000-0000-000000000004",
    ]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await query.listEntries("77777777-7777-7777-7777-777777777777", {
      ...opts,
      cursor: page1.nextCursor!,
    });
    expect(page2.entries.map((e) => e.id)).toEqual([
      "aaaaaaaa-0000-0000-0000-000000000003",
      "aaaaaaaa-0000-0000-0000-000000000002",
    ]);
    expect(page2.nextCursor).not.toBeNull();

    const page3 = await query.listEntries("77777777-7777-7777-7777-777777777777", {
      ...opts,
      cursor: page2.nextCursor!,
    });
    expect(page3.entries.map((e) => e.id)).toEqual(["aaaaaaaa-0000-0000-0000-000000000001"]);
    expect(page3.nextCursor).toBeNull();

    const allIds = [...page1.entries, ...page2.entries, ...page3.entries].map((e) => e.id);
    expect(allIds).toHaveLength(dataset.length);
    expect(new Set(allIds).size).toBe(dataset.length); // no duplicates
    expect(new Set(dataset.map((r) => r.id))).toEqual(new Set(allIds)); // no gaps
  });

  it("applies provider/model/callSite/status filters in combination against a faked store", async () => {
    const dataset: FakeRow[] = [
      fakeDatasetRow("bbbbbbbb-0000-0000-0000-000000000001", "2026-01-01T00:00:00.000Z", {
        provider: "bedrock",
        model: "claude-3",
        call_site: "layer2_propositions",
        status: "error",
      }),
      fakeDatasetRow("bbbbbbbb-0000-0000-0000-000000000002", "2026-01-02T00:00:00.000Z", {
        provider: "bedrock",
        model: "claude-3",
        call_site: "layer2_propositions",
        status: "success", // differs only by status — must be excluded
      }),
      fakeDatasetRow("bbbbbbbb-0000-0000-0000-000000000003", "2026-01-03T00:00:00.000Z", {
        provider: "vertex",
        model: "claude-3",
        call_site: "layer2_propositions",
        status: "error", // differs only by provider — must be excluded
      }),
    ];
    const pool = fakePoolWithDataset(dataset);
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const query = new PgUsageQuery({ default: pool }, tenantResolver);

    const page = await query.listEntries("88888888-8888-8888-8888-888888888888", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      filters: { provider: "bedrock", model: "claude-3", callSite: "layer2_propositions", status: "error" },
      limit: 50,
    });

    expect(page.entries.map((e) => e.id)).toEqual(["bbbbbbbb-0000-0000-0000-000000000001"]);
  });
});
