// The one per-adapter integration suite for PostgresTenantStateAuditor
// (rule-testing rule 7 — real dependency only). Shares the same migration
// files and Postgres instance conventions as
// postgres-tenant-license-store.integration.test.ts.
//
// Proves the property that distinguishes this adapter from
// PostgresTenantLicenseStore: it works with NO `app.tenant_id` session
// variable set on the connection at all, because
// `licensing.tenant_ids_with_state` is a SECURITY DEFINER function that
// deliberately bypasses the `tenant_isolation` RLS policy (see this
// adapter's own header comment).
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PgPool } from "./postgres-tenant-license-store.js";
import { PostgresTenantLicenseStore } from "./postgres-tenant-license-store.js";
import { PostgresTenantStateAuditor } from "./postgres-tenant-state-auditor.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LICENSING_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0002_create_tenant_state.sql");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

describe("PostgresTenantStateAuditor — real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantWithRow = randomUUID();
  const tenantWithoutRow = randomUUID();
  const tenantUnrelated = randomUUID();

  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });
  const licensingPool = pool as unknown as PgPool;
  const licenseStore = new PostgresTenantLicenseStore(licensingPool);
  const auditor = new PostgresTenantStateAuditor(licensingPool);

  beforeAll(async () => {
    await client.connect();

    await client.query("CREATE SCHEMA IF NOT EXISTS licensing;");
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");

    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query(
      `INSERT INTO tenancy.tenant (id, key, name) VALUES
        ($1, $2, 'Auditor Test Tenant With Row'),
        ($3, $4, 'Auditor Test Tenant Without Row'),
        ($5, $6, 'Auditor Test Tenant Unrelated');`,
      [
        tenantWithRow,
        `auditor-test-tenant-with-row-${tenantWithRow}`,
        tenantWithoutRow,
        `auditor-test-tenant-without-row-${tenantWithoutRow}`,
        tenantUnrelated,
        `auditor-test-tenant-unrelated-${tenantUnrelated}`,
      ],
    );

    await client.query(readFileSync(LICENSING_MIGRATION_PATH, "utf-8"));

    // Seed through the real store adapter (never raw SQL against this
    // module's own table from a test that has the port available) — this
    // also gives tenantWithRow a real `licensing.tenant_state` row;
    // tenantWithoutRow and tenantUnrelated deliberately get none.
    await licenseStore.write(tenantWithRow, {
      notValidSince: new Date("2026-01-01T00:00:00.000Z"),
      notValidReason: "trial_expired",
    });
  });

  afterAll(async () => {
    await pool.end();
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2, $3);", [
      tenantWithRow,
      tenantWithoutRow,
      tenantUnrelated,
    ]);
    await client.end();
  });

  it("returns exactly the tenant ids that have a licensing.tenant_state row, with NO app.tenant_id session variable set at all", async () => {
    const result = await auditor.listTenantIdsWithState([tenantWithRow, tenantWithoutRow, tenantUnrelated]);

    expect(result).toEqual(new Set([tenantWithRow]));
  });

  it("succeeds on a connection that has never once had app.tenant_id set, proving no dependency on RLS context", async () => {
    // A fresh, dedicated connection (never touched by
    // PostgresTenantLicenseStore's own SET LOCAL sequence, which is scoped
    // to and reverts at the end of its own transactions anyway) —
    // current_setting(..., true) on it returns NULL, the same "never set"
    // state the tenant_isolation policy would fail closed against, yet the
    // SECURITY DEFINER function still resolves correctly because it bypasses
    // that policy entirely via function-owner privilege.
    const freshClient = new Client({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    await freshClient.connect();
    try {
      const { rows: settingRows } = await freshClient.query<{ t: string | null }>(
        "SELECT current_setting('app.tenant_id', true) AS t",
      );
      expect(settingRows[0]?.t).toBeNull();

      const { rows } = await freshClient.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM licensing.tenant_ids_with_state($1)",
        [[tenantWithRow, tenantWithoutRow]],
      );
      expect(rows).toEqual([{ tenant_id: tenantWithRow }]);
    } finally {
      await freshClient.end();
    }
  });
});
