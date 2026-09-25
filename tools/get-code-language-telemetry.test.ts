// Unit tests for tools/get-code-language-telemetry.ts (docs/rules/rule-testing.md rule 1).
// `collectLanguageDistributionReport`/`buildLanguageTelemetryReport` are exercised against a fake
// reader (rule-testing rule 4 — a port, not a real Postgres) so the per-tenant failure-isolation
// contract (docs/plans/plan-extend-graph.md Phase 6's own "one tenant's call failing... must never
// abort the whole run" requirement) is proven with no DB involved; `asSingleConnectionPgPool` is
// exercised against a fake `pg` `PoolClient` to prove the BEGIN/COMMIT/ROLLBACK no-op contract this
// file's own header comment describes. The real query/role/RLS behavior of
// `readTenantLanguageDistribution` itself is only provable against real Postgres — that lives in
// `PgDocumentStore`'s own integration suite (postgres-adapters.integration.test.ts), which this
// script's read path calls through unmodified.

import { describe, expect, it, vi } from "vitest";

import type { CodeLanguageDistributionEntry } from "@knowhow/indexing";

import {
  asSingleConnectionPgPool,
  buildLanguageTelemetryReport,
  collectLanguageDistributionReport,
  type TenantLanguageDistributionResult,
} from "./get-code-language-telemetry.js";

describe("collectLanguageDistributionReport", () => {
  it("continues past one tenant's rejection, reporting it skipped-with-error while every other tenant's real counts are still present", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const distributions: Record<string, CodeLanguageDistributionEntry[]> = {
      "tenant-a": [{ language: "typescript", documentCount: 5 }],
      "tenant-c": [{ language: "python", documentCount: 2 }],
    };
    const readOne = vi.fn(async (tenantId: string) => {
      if (tenantId === "tenant-b") {
        throw new Error("connection refused");
      }
      return distributions[tenantId] ?? [];
    });

    const results = await collectLanguageDistributionReport(["tenant-a", "tenant-b", "tenant-c"], readOne);

    expect(results).toEqual([
      { tenantId: "tenant-a", ok: true, distribution: [{ language: "typescript", documentCount: 5 }] },
      { tenantId: "tenant-b", ok: false, error: "connection refused" },
      { tenantId: "tenant-c", ok: true, distribution: [{ language: "python", documentCount: 2 }] },
    ]);
    expect(readOne).toHaveBeenCalledTimes(3);
    errorSpy.mockRestore();
  });

  it("returns an empty array for zero tenants, never erroring", async () => {
    const readOne = vi.fn();
    expect(await collectLanguageDistributionReport([], readOne)).toEqual([]);
    expect(readOne).not.toHaveBeenCalled();
  });
});

describe("buildLanguageTelemetryReport", () => {
  it("splits succeeded vs skipped tenants and carries an explicit 'N of M tenants covered' fact via the two id lists", () => {
    const results: TenantLanguageDistributionResult[] = [
      { tenantId: "tenant-a", ok: true, distribution: [{ language: "typescript", documentCount: 5 }] },
      { tenantId: "tenant-b", ok: false, error: "connection refused" },
      { tenantId: "tenant-c", ok: true, distribution: [] },
    ];

    const report = buildLanguageTelemetryReport(results);

    expect(report.totalTenantCount).toBe(3);
    expect(report.succeededTenantIds).toEqual(["tenant-a", "tenant-c"]);
    expect(report.skippedTenantIds).toEqual(["tenant-b"]);
    expect(report.perTenant).toEqual([
      { tenantId: "tenant-a", distribution: [{ language: "typescript", documentCount: 5 }] },
      { tenantId: "tenant-c", distribution: [] },
    ]);
  });

  it("reports full coverage (zero skipped) when every tenant succeeds", () => {
    const report = buildLanguageTelemetryReport([{ tenantId: "tenant-a", ok: true, distribution: [] }]);
    expect(report.skippedTenantIds).toEqual([]);
    expect(report.succeededTenantIds).toEqual(["tenant-a"]);
  });
});

describe("asSingleConnectionPgPool", () => {
  it("no-ops BEGIN/COMMIT/ROLLBACK (case-insensitive) while passing every other statement through to the real client", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const realClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [{ language: "typescript", document_count: "1" }] };
      }),
    };

    const pool = asSingleConnectionPgPool(realClient as never);
    const client = await pool.connect();

    await client.query("begin");
    await client.query("SET LOCAL app.tenant_id = $1", ["tenant-a"]);
    const result = await client.query<{ language: string }>("SELECT metadata->>'language' AS language FROM documents");
    await client.query("COMMIT");
    await client.query("Rollback");
    client.release();

    // Only the SET LOCAL and the real SELECT reach the underlying client — the three
    // transaction-boundary statements never do (the outer withRoleScopedTenantTransaction call
    // owns the real transaction boundary, not this shim).
    expect(calls.map((c) => c.sql)).toEqual(["SET LOCAL app.tenant_id = $1", "SELECT metadata->>'language' AS language FROM documents"]);
    expect(result.rows).toEqual([{ language: "typescript", document_count: "1" }]);
  });

  it("returns the same underlying connection on every connect() call (never opens a second real connection)", async () => {
    const realClient = { query: vi.fn(async () => ({ rows: [] })) };
    const pool = asSingleConnectionPgPool(realClient as never);

    const clientA = await pool.connect();
    const clientB = await pool.connect();

    await clientA.query("SELECT 1");
    await clientB.query("SELECT 2");

    expect(realClient.query).toHaveBeenCalledTimes(2);
  });
});
