// Per-adapter integration suite for `PgMemoryCostingStore` (plan-agent-memory.md P4-4; docs/rules/rule-testing.md rule 7,
// real dependency only). Applies indexing/'s real migration 0029 verbatim on the dedicated test database. Proves the
// defaults, the partial/clearing upsert, concurrent partial sets, reset, FORCE RLS and cross-tenant isolation (raw SQL
// under a disposable non-superuser role plus the adapter itself).
//
// Requires: doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test <vitest>

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { DEFAULT_MEMORY_COSTING, MemoryCostingValidationError } from "../../domain/memory-costing.js";
import { PgMemoryCostingStore } from "./pg-memory-costing-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = ["migrations/0029_create_memory_costing_settings.sql", "migrations/0030_memory_costing_capture_allowed.sql", "migrations/0032_memory_costing_reflect.sql"].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "indexing_memory_costing_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

describe("indexing/adapters/postgres — PgMemoryCostingStore against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const store = new PgMemoryCostingStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP TABLE IF EXISTS memory_costing_settings CASCADE;");
    for (const migrationPath of MIGRATIONS) await setupClient.query(readFileSync(migrationPath, "utf-8"));
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON memory_costing_settings TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS memory_costing_settings CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
    await pool.end();
  });

  it("applies the migration twice without error (idempotent DDL)", async () => {
    for (const m of MIGRATIONS) await setupClient.query(readFileSync(m, "utf-8"));
  });

  it("reads the defaults, observations off, when no row exists (get and resolve)", async () => {
    const t = randomUUID();
    const got = await store.get(t);
    expect(got).toEqual({ ...DEFAULT_MEMORY_COSTING, lastRunAt: null, lastStopReason: null, lastRunNotesProcessed: null, isDefault: true });
    expect(await store.resolve(t)).toEqual(DEFAULT_MEMORY_COSTING);
  });

  it("round-trips a full patch, with BIGINT money returned as a number", async () => {
    const t = randomUUID();
    const patch = {
      observationsEnabled: true, captureAllowed: false, spendLimitMicroUsd: 5_000_000, period: "daily" as const, perRunTokenCap: 50_000,
      modelTier: "general" as const, groupingModelTier: "indexing" as const, beliefModelTier: "general" as const,
      clusterSizeCap: 10, minIntervalMinutes: 60, defaultTtlDays: 90, llmConcurrency: 4, alertPct: 80,
      reflectEnabled: true, reflectSpendLimitMicroUsd: 2_500_000, reflectMemberRatePerMin: 12,
    };
    const set = await store.set(t, patch);
    expect(set).toMatchObject({ ...patch, isDefault: false, lastRunAt: null });
    expect(await store.resolve(t)).toEqual(patch);
  });

  it("a partial set keeps the other stored fields and null clears a nullable one", async () => {
    const t = randomUUID();
    await store.set(t, { observationsEnabled: true, spendLimitMicroUsd: 1_000_000, alertPct: 50 });
    const after = await store.set(t, { alertPct: null, clusterSizeCap: 7 });
    expect(after).toMatchObject({ observationsEnabled: true, spendLimitMicroUsd: 1_000_000, alertPct: null, clusterSizeCap: 7 });
  });

  it("a first partial set materializes the unspecified fields at the defaults", async () => {
    const t = randomUUID();
    expect(await store.set(t, { spendLimitMicroUsd: 2_000_000 })).toMatchObject({
      ...DEFAULT_MEMORY_COSTING, spendLimitMicroUsd: 2_000_000, isDefault: false,
    });
  });

  it("two concurrent sets of different fields both land", async () => {
    const t = randomUUID();
    await Promise.all([store.set(t, { observationsEnabled: true }), store.set(t, { clusterSizeCap: 33 }), store.set(t, { alertPct: 90 })]);
    expect(await store.resolve(t)).toMatchObject({ observationsEnabled: true, clusterSizeCap: 33, alertPct: 90 });
  });

  it("rejects an invalid or empty patch before touching the database", async () => {
    const t = randomUUID();
    await expect(store.set(t, { alertPct: 101 })).rejects.toBeInstanceOf(MemoryCostingValidationError);
    await expect(store.set(t, { alertPct: 100 })).rejects.toBeInstanceOf(MemoryCostingValidationError);
    await expect(store.set(t, {})).rejects.toBeInstanceOf(MemoryCostingValidationError);
    expect((await store.get(t)).isDefault).toBe(true);
  });

  it("the database CHECKs reject out-of-range values written around the validator", async () => {
    await expect(
      setupClient.query("INSERT INTO memory_costing_settings (tenant_id, alert_percent) VALUES ($1, 0)", [randomUUID()]),
    ).rejects.toThrow(/check/i);
    await expect(
      setupClient.query("INSERT INTO memory_costing_settings (tenant_id, alert_percent) VALUES ($1, 100)", [randomUUID()]),
    ).rejects.toThrow(/check/i);
  });

  it("reflect is off by default with no limit and 6 per minute, and the reflect CHECKs hold around the validator", async () => {
    const t = randomUUID();
    await store.set(t, { observationsEnabled: true });
    expect(await store.resolve(t)).toMatchObject({ reflectEnabled: false, reflectSpendLimitMicroUsd: null, reflectMemberRatePerMin: 6 });
    await expect(setupClient.query("INSERT INTO memory_costing_settings (tenant_id, reflect_member_rate_per_min) VALUES ($1, 0)", [randomUUID()])).rejects.toThrow(/check/i);
    await expect(setupClient.query("INSERT INTO memory_costing_settings (tenant_id, reflect_spend_limit_micro_usd) VALUES ($1, -1)", [randomUUID()])).rejects.toThrow(/check/i);
  });

  it("recordRun writes only the last-run fields, shows in get, leaves a tenant without settings alone, and rejects free text", async () => {
    const t = randomUUID();
    const none = randomUUID();
    await store.set(t, { observationsEnabled: true, perRunTokenCap: 10, clusterSizeCap: 9 });
    const at = new Date("2026-12-27T09:00:00.000Z");
    await store.recordRun(t, { at, stopReason: "period_limit", notesProcessed: 12 });
    expect(await store.get(t)).toMatchObject({ lastRunAt: at.toISOString(), lastStopReason: "period_limit", lastRunNotesProcessed: 12, observationsEnabled: true, clusterSizeCap: 9 });
    await store.recordRun(none, { at, stopReason: "completed", notesProcessed: 1 });
    expect((await store.get(none)).isDefault).toBe(true);
    await expect(store.recordRun(t, { at, stopReason: "Because the user said so", notesProcessed: 1 })).rejects.toBeInstanceOf(MemoryCostingValidationError);
    await expect(store.recordRun(t, { at, stopReason: "completed", notesProcessed: -1 })).rejects.toBeInstanceOf(MemoryCostingValidationError);
    expect((await store.get(t)).lastStopReason).toBe("period_limit");
  });

  it("capture is allowed by default, switches off per tenant, and a tenant with no row is unaffected by another's switch", async () => {
    const a = randomUUID();
    const b = randomUUID();
    expect((await store.get(a)).captureAllowed).toBe(true);
    await store.set(a, { captureAllowed: false });
    expect((await store.resolve(a)).captureAllowed).toBe(false);
    expect((await store.resolve(b)).captureAllowed).toBe(true);
    await store.set(b, { clusterSizeCap: 5 });
    expect((await store.resolve(b)).captureAllowed).toBe(true);
    await store.set(a, { captureAllowed: true });
    expect((await store.resolve(a)).captureAllowed).toBe(true);
  });

  it("reset removes the row, so the tenant reads the defaults again", async () => {
    const t = randomUUID();
    await store.set(t, { observationsEnabled: true });
    const after = await store.reset(t);
    expect(after.isDefault).toBe(true);
    expect((await store.get(t)).observationsEnabled).toBe(false);
  });

  it("resolve falls back to the defaults (observations off) when the read fails, but capture fails closed", async () => {
    const seen: unknown[] = [];
    const broken = new PgMemoryCostingStore(pools, { resolve: async () => { throw new Error("boom"); } }, (e) => seen.push(e));
    expect(await broken.resolve(randomUUID())).toEqual({ ...DEFAULT_MEMORY_COSTING, captureAllowed: false });
    expect(seen).toHaveLength(1);
  });

  describe("cross-tenant RLS", () => {
    it("the table has FORCE ROW LEVEL SECURITY and the tenant_isolation policy", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'memory_costing_settings'",
      );
      expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const pol = await setupClient.query("SELECT 1 FROM pg_policies WHERE tablename = 'memory_costing_settings' AND policyname = 'tenant_isolation'");
      expect(pol.rowCount).toBe(1);
    });

    it("a raw query under a non-superuser role sees only its own tenant's row", async () => {
      const a = randomUUID();
      const b = randomUUID();
      await store.set(a, { observationsEnabled: true });
      await store.set(b, { observationsEnabled: false });
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
        const { rows } = await setupClient.query("SELECT tenant_id FROM memory_costing_settings WHERE tenant_id IN ($1, $2)", [a, b]);
        expect(rows).toEqual([{ tenant_id: a }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("tenant B never sees, resets or overwrites tenant A's settings through the adapter", async () => {
      const a = randomUUID();
      const b = randomUUID();
      await store.set(a, { observationsEnabled: true, spendLimitMicroUsd: 9_000_000 });
      expect((await store.get(b)).isDefault).toBe(true);
      await store.reset(b);
      await store.set(b, { clusterSizeCap: 5 });
      expect(await store.get(a)).toMatchObject({ observationsEnabled: true, spendLimitMicroUsd: 9_000_000, clusterSizeCap: 20 });
    });
  });
});
