// The one integration suite for `TenantEntitlementWriterImpl.grantTrial`'s
// actual SQL (rule-testing rule 7 — real Postgres, never a mock; docs/plans/
// plan-deliver-licensing.md task #12). Mirrors
// adapters/postgres/postgres-tenant-license-store.integration.test.ts's exact
// structure: both real migration files read verbatim with `readFileSync` (the
// artifacts that actually ship, never a hand-copied duplicate), a real
// `tenancy.tenant` row to satisfy the FK, and a Client for fixtures + a Pool
// for the class under test.
//
// Proves what the faked-pool unit test (tenant-entitlement-writer-impl.test.ts)
// structurally cannot: that `ON CONFLICT (tenant_id) DO NOTHING` really is a
// TRUE no-op on a retry against a real Postgres — spec-licensing.md Decision
// 5's precise guarantee that "a retried call after a crash is therefore a
// true no-op if the first attempt already landed (never a second, later, or
// shorter trial window)". The unit test can only assert the SQL text; only a
// real server can prove the SECOND call with a DIFFERENT expiresAt leaves the
// FIRST call's window intact.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { PgPool } from "../adapters/postgres/postgres-tenant-license-store.js";
import { PostgresTenantLicenseStore } from "../adapters/postgres/postgres-tenant-license-store.js";
import { TenantEntitlementWriterImpl } from "./tenant-entitlement-writer-impl.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LICENSING_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../adapters/postgres/migrations/0002_create_tenant_state.sql",
);
// tenancy/'s own real migration — read verbatim (same convention as the
// sibling tenant-license-store suite) so this suite's FK fixture is never a
// second, divergent definition of a table licensing/ doesn't own.
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

interface TenantStateRow {
  tenant_id: string;
  not_valid_since: Date | null;
  not_valid_reason: string | null;
}

describe("TenantEntitlementWriterImpl.grantTrial — real Postgres", () => {
  const client = new Client(CONNECTION);
  const pool = new Pool(CONNECTION);
  // pg's Pool satisfies this class's minimal PgPool shape (connect() ->
  // query/release) — same cast the sibling tenant-license-store suite uses.
  const licensingPool = pool as unknown as PgPool;
  const writer = new TenantEntitlementWriterImpl(licensingPool, new PostgresTenantLicenseStore(licensingPool));

  const tenantId = randomUUID();

  beforeAll(async () => {
    await client.connect();

    await client.query("CREATE SCHEMA IF NOT EXISTS licensing;");
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");

    const { rows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!rows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Licensing grantTrial Test Tenant');",
      [tenantId, `licensing-grant-trial-tenant-${tenantId}`],
    );

    // Re-asserted immediately before applying 0002 (which assumes the schema
    // already exists — `0001_*.sql` owns creating it): a neighboring suite on
    // this same shared Postgres tears the whole `licensing` schema down in
    // its own afterAll (see postgres-deployment-license-store.integration.
    // test.ts's header), so the schema's existence must be re-established
    // adjacent to the statement that needs it, not merely at the top of this
    // hook (rule-testing rule 5 — remove the ordering hazard rather than
    // tolerate an occasional "schema licensing does not exist").
    await client.query("CREATE SCHEMA IF NOT EXISTS licensing;");
    // The exact production artifact — read and applied verbatim.
    await client.query(readFileSync(LICENSING_MIGRATION_PATH, "utf-8"));
  });

  beforeEach(async () => {
    // This suite's own rows only — the FK tenant row is created once in
    // beforeAll and removed in afterAll.
    await client.query("DELETE FROM licensing.tenant_state WHERE tenant_id = $1;", [tenantId]);
  });

  afterAll(async () => {
    await pool.end();
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");
    await client.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantId]);
    await client.end();
  });

  /** Reads this tenant's rows through the superuser fixture connection,
   * bypassing the adapter entirely — an independent view of what actually
   * landed, not a re-read through the code under test. */
  async function readRows(): Promise<TenantStateRow[]> {
    const { rows } = await client.query<TenantStateRow>(
      "SELECT tenant_id, not_valid_since, not_valid_reason FROM licensing.tenant_state WHERE tenant_id = $1;",
      [tenantId],
    );
    return rows;
  }

  it("inserts a single trial_expired row dated at the given expiresAt on the first call", async () => {
    const expiresAt = new Date("2026-08-18T00:00:00.000Z");

    await writer.grantTrial(tenantId, expiresAt);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.not_valid_reason).toBe("trial_expired");
    expect(rows[0]?.not_valid_since?.getTime()).toBe(expiresAt.getTime());
  });

  it("is a TRUE no-op on a retry: a second call with a DIFFERENT expiresAt leaves exactly one row, still carrying the FIRST call's window", async () => {
    const firstExpiresAt = new Date("2026-08-18T00:00:00.000Z");
    // Deliberately LATER than the first — if ON CONFLICT DO NOTHING were
    // really a DO UPDATE, this retry would silently extend the trial.
    const secondExpiresAt = new Date("2026-12-31T00:00:00.000Z");

    await writer.grantTrial(tenantId, firstExpiresAt);
    await writer.grantTrial(tenantId, secondExpiresAt);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.not_valid_since?.getTime()).toBe(firstExpiresAt.getTime());
    expect(rows[0]?.not_valid_since?.getTime()).not.toBe(secondExpiresAt.getTime());
    expect(rows[0]?.not_valid_reason).toBe("trial_expired");
  });

  it("is a no-op on a retry with an EARLIER expiresAt too (never a shorter trial window either)", async () => {
    const firstExpiresAt = new Date("2026-08-18T00:00:00.000Z");
    const earlierExpiresAt = new Date("2026-08-05T00:00:00.000Z");

    await writer.grantTrial(tenantId, firstExpiresAt);
    await writer.grantTrial(tenantId, earlierExpiresAt);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.not_valid_since?.getTime()).toBe(firstExpiresAt.getTime());
  });

  it("does not overwrite a row a different write path already established for the tenant (e.g. a lapse recorded before the retry)", async () => {
    // The retry-safety guarantee is about the ROW, not just about repeated
    // grantTrial calls: once any row exists, grantTrial must leave it alone.
    await new PostgresTenantLicenseStore(licensingPool).write(tenantId, {
      notValidSince: new Date("2026-01-01T00:00:00.000Z"),
      notValidReason: "subscription_lapsed",
    });

    await writer.grantTrial(tenantId, new Date("2026-08-18T00:00:00.000Z"));

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.not_valid_reason).toBe("subscription_lapsed");
    expect(rows[0]?.not_valid_since?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("reports the write through onWrite on every non-throwing attempt, including the no-op retry", async () => {
    const calls: Array<{ tenantId: string; action: string }> = [];
    const instrumented = new TenantEntitlementWriterImpl(
      licensingPool,
      new PostgresTenantLicenseStore(licensingPool),
      (id, action) => void calls.push({ tenantId: id, action }),
    );

    await instrumented.grantTrial(tenantId, new Date("2026-08-18T00:00:00.000Z"));
    await instrumented.grantTrial(tenantId, new Date("2026-12-31T00:00:00.000Z"));

    expect(calls).toEqual([
      { tenantId, action: "grantTrial" },
      { tenantId, action: "grantTrial" },
    ]);
  });
});
