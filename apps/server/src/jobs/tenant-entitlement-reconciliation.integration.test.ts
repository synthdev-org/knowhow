// The one combined integration suite for `TenantEntitlementReconciliation`
// (docs/rules/rule-testing.md rule 7 — real dependency only, never a mock;
// plan-deliver-licensing.md §8.7 task #17 / audit item P2.14). Applies
// tenancy/'s and licensing/'s OWN real migration files verbatim (same
// readFileSync convention as
// packages/licensing/src/adapters/postgres/postgres-tenant-license-store.integration.test.ts),
// so this suite proves the artifacts that actually ship.
//
// Everything up to this file is already covered elsewhere at a narrower
// grain: pg-tenant-lister.integration.test.ts and
// postgres-tenant-state-auditor.integration.test.ts each separately prove
// their OWN adapter against real Postgres, and
// tenant-entitlement-reconciliation.test.ts unit-tests the job's diff/
// age-bucket logic with fully faked ports. Nothing else wires the REAL job
// with BOTH real adapters together end to end — that is this file's entire
// job (plan's own §9 "Reconciliation query <-> orphaned tenant" test row,
// now run against a fully real chain instead of split across separate
// adapter tests). `onOrphanedTenant` itself stays a fake capturing callback
// here (no real OTel counter) — turning it into a real counter increment is
// main.ts's composition-root concern, not this job's, and is covered by
// apps/server/src/__tests__/main.test.ts's own wiring tests instead.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgTenantLister, type TenantSummary } from "@knowhow/tenancy";
import { PostgresTenantStateAuditor, SYSTEM_CLOCK, type PgPool } from "@knowhow/licensing";

import { TenantEntitlementReconciliation } from "./tenant-entitlement-reconciliation.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);
const LICENSING_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../packages/licensing/src/adapters/postgres/migrations/0002_create_tenant_state.sql",
);

const MIN_AGE_MS = 60 * 60 * 1000; // 1 hour, matching spec-licensing.md Decision 4's default (same as main.ts's d.15 wiring)

describe("TenantEntitlementReconciliation — real PgTenantLister + real PostgresTenantStateAuditor against real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  // A single shared `Pool` for both real adapters — mirrors main.ts's d.15
  // wiring exactly (`new PgTenantLister(pools.default)` and
  // `new PostgresTenantStateAuditor(pools.default)` both against the SAME
  // `pools.default` instance), not two disconnected fixtures.
  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });
  // pg's Pool satisfies both adapters' minimal shapes (PgClient's query(),
  // PgPool's connect() -> query/release) — same cast convention
  // postgres-tenant-state-auditor.integration.test.ts's own suite uses.
  const licensingPool = pool as unknown as PgPool;

  const orphanTenantId = randomUUID();
  const coveredTenantId = randomUUID();
  // Backdated well past MIN_AGE_MS (2 hours), landing both candidates in the
  // job's "1h-1d" age bucket (tenant-entitlement-reconciliation.ts's
  // ageBucketFor: [1h, 1d) boundary) — chosen deliberately so the assertion
  // below pins an exact, non-trivial bucket value, not just "some string".
  const createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000);

  beforeAll(async () => {
    await client.connect();

    // licensing/'s 0001_*.sql (a different migration, not applied here — see
    // the sibling per-adapter suites' own header comments) is what normally
    // runs `CREATE SCHEMA IF NOT EXISTS licensing` in production; this suite
    // only needs 0002_*.sql's table/function, so it creates the schema
    // itself first, same as postgres-tenant-license-store.integration.test.ts's
    // own beforeAll.
    await client.query("CREATE SCHEMA IF NOT EXISTS licensing;");

    // Defensive reset before applying — see the sibling per-adapter suites'
    // own header comments: this suite owns tearing its own schema back down
    // in afterAll, so a prior interrupted run must not fail this one with
    // "relation/function already exists".
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");

    // Unlike the sibling per-adapter suites (which each own the ENTIRE
    // tenancy schema for their own run and freely `DROP SCHEMA tenancy
    // CASCADE`), this suite must NOT drop-and-recreate `tenancy.tenant`
    // wholesale: `CASCADE` would also drop every OTHER schema's table that
    // holds an FK into it (identity.api_key, licensing.tenant_state,
    // indexing's tenant-scoped tables, ...) — a real hazard on the shared
    // compose/CI Postgres instance this suite's own migration file header
    // comment documents ("a real, documented cross-suite ordering hazard").
    // `IF NOT EXISTS` on the migration's own CREATE TABLE (see that file's
    // header comment) makes it safe to apply idempotently instead.
    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf8"));
    }

    // The exact production artifact for this suite's own table — read and
    // applied verbatim, after tenancy.tenant is guaranteed to exist (FK
    // dependency order).
    await client.query(readFileSync(LICENSING_MIGRATION_PATH, "utf8"));

    await client.query(
      `INSERT INTO tenancy.tenant (id, key, name, created_at) VALUES
        ($1, $2, 'Reconciliation Test Tenant — Orphan', $3),
        ($4, $5, 'Reconciliation Test Tenant — Covered', $3);`,
      [
        orphanTenantId,
        `reconciliation-test-tenant-orphan-${orphanTenantId}`,
        createdAt,
        coveredTenantId,
        `reconciliation-test-tenant-covered-${coveredTenantId}`,
      ],
    );

    // Only the covered tenant gets a matching licensing.tenant_state row —
    // the orphan deliberately gets none. Seeded via raw SQL (the connecting
    // role is a superuser and bypasses RLS regardless of FORCE — same fact
    // postgres-tenant-state-auditor.integration.test.ts's own suite
    // documents), which is fine here: this suite is proving
    // TenantEntitlementReconciliation's READ-side wiring, not
    // PostgresTenantLicenseStore's write path (that adapter has its own
    // dedicated integration suite already).
    await client.query(
      `INSERT INTO licensing.tenant_state (tenant_id, not_valid_since, not_valid_reason) VALUES ($1, $2, $3);`,
      [coveredTenantId, new Date("2026-01-01T00:00:00.000Z"), "trial_expired"],
    );
  });

  afterAll(async () => {
    await pool.end();
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [orphanTenantId, coveredTenantId]);
    await client.end();
  });

  it("reports exactly the orphaned tenant (no matching licensing.tenant_state row), with the correct age bucket, via the real chain end to end", async () => {
    const tenantLister = new PgTenantLister(client);
    const tenantStateAuditor = new PostgresTenantStateAuditor(licensingPool);
    const onOrphanedTenantCalls: Array<{ tenant: TenantSummary; ageBucket: string }> = [];

    const reconciliation = new TenantEntitlementReconciliation({
      tenantLister,
      tenantStateAuditor,
      clock: SYSTEM_CLOCK,
      minAgeMs: MIN_AGE_MS,
      onOrphanedTenant: (tenant, ageBucket) => {
        onOrphanedTenantCalls.push({ tenant, ageBucket });
      },
    });

    await reconciliation.run();

    expect(onOrphanedTenantCalls).toHaveLength(1);
    expect(onOrphanedTenantCalls[0]?.tenant.id).toBe(orphanTenantId);
    expect(onOrphanedTenantCalls[0]?.ageBucket).toBe("1h-1d");
  });
});
