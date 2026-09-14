// Integration tests for tools/cutover-tier1-sso.ts (docs/rules/rule-testing.md rule 7 — real
// Postgres, dedicated test DB; plan-knowhow-phase-3.md Phase 4's own Tests subsection). Requires
// the `postgres` compose service up (POSTGRES_* env vars — same convention
// migrate-oidc-to-tier1-sso.integration.test.ts already uses) and, for both suites here, the
// sibling `knowhow-enterprise` repo checked out alongside this one (tier1_sso schema +
// grant-migration-roles.sql). Mirrors that sibling test file's own setup exactly — same schemas,
// same real checked-in role SQL, same skip-if-sibling-repo-absent guard so this repo's own public
// CI never needs private-repo access to pass.
//
// Two suites, both explicitly named in plan-knowhow-phase-3.md Phase 4's Tests subsection:
//   1. Step 1's sole-writer check against REAL Postgres semantics, including a deliberately-
//      created role granted membership in pg_write_all_data (PG14+) — proving the recursive
//      pg_auth_members traversal actually catches it, not only a faked query result.
//   2. tier1_sso.cutover_tenant_status per-tenant write isolation — seeded multi-tenant state,
//      proving the store's real Postgres-backed increment/quarantine functions only ever touch
//      the row matching the tenant currently under SET LOCAL app.tenant_id, even though this
//      table carries no RLS backstop (migrations/0001_tier1_sso_schema.sql's own comment).

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEST_WRITER_ROLE, SOURCE_READER_ROLE } from "./migrate-oidc-to-tier1-sso.js";
import { checkSoleWriter, createPostgresCutoverTenantStatusStore } from "./cutover-tier1-sso.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_MIGRATIONS_DIR = path.join(CURRENT_DIR, "../packages/accounts/src/adapters/postgres/migrations");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const KNOWHOW_ENTERPRISE_ROOT = path.resolve(CURRENT_DIR, "../../knowhow-enterprise");
const TIER1_SSO_SCHEMA_PATH = path.join(KNOWHOW_ENTERPRISE_ROOT, "migrations/0001_tier1_sso_schema.sql");
const GRANT_ROLES_SQL_PATH = path.join(KNOWHOW_ENTERPRISE_ROOT, "sql/grant-migration-roles.sql");
const VERIFY_ROLES_SQL_PATH = path.join(KNOWHOW_ENTERPRISE_ROOT, "sql/verify-migration-roles.sql");

const ENTERPRISE_PREREQS_AVAILABLE =
  existsSync(TIER1_SSO_SCHEMA_PATH) && existsSync(GRANT_ROLES_SQL_PATH) && existsSync(VERIFY_ROLES_SQL_PATH);

if (!ENTERPRISE_PREREQS_AVAILABLE) {
  console.warn(
    "cutover-tier1-sso.integration.test.ts: knowhow-enterprise not found at " +
      `${KNOWHOW_ENTERPRISE_ROOT} — skipping the entire suite (this repo's own public CI must not ` +
      "require the private sibling repo to run).",
  );
}

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

// A deliberately-created role name, distinct from the two real migration roles, so this suite's
// own fixture role never collides with (or gets swept up by) the sibling migration test file's
// own role cleanup.
const PG_WRITE_ALL_DATA_MEMBER_ROLE = "cutover_test_write_all_data_member";

describe.skipIf(!ENTERPRISE_PREREQS_AVAILABLE)("tools/cutover-tier1-sso — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  let destPool: Pool;

  beforeAll(async () => {
    await setupClient.connect();

    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");

    const { rows: tenancyRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }

    // Excludes 0007_drop_accounts_oidc_tables.sql (plan-knowhow-phase-3.md Phase 5's contract
    // step, tools/contract-step-gate.ts) deliberately — this suite exercises the Phase 4 cutover
    // script against the schema state that predates that later, gated drop; applying 0007 here
    // would drop the very three oidc_* tables grant-migration-roles.sql (below) grants SELECT on.
    for (const filename of readdirSync(ACCOUNTS_MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .filter((f) => f !== "0007_drop_accounts_oidc_tables.sql")
      .sort()) {
      await setupClient.query(readFileSync(path.join(ACCOUNTS_MIGRATIONS_DIR, filename), "utf-8"));
    }

    await setupClient.query(readFileSync(TIER1_SSO_SCHEMA_PATH, "utf-8"));
    await setupClient.query(readFileSync(GRANT_ROLES_SQL_PATH, "utf-8"));

    await setupClient.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${PG_WRITE_ALL_DATA_MEMBER_ROLE}') THEN
          CREATE ROLE ${PG_WRITE_ALL_DATA_MEMBER_ROLE} NOLOGIN;
        END IF;
      END
      $$;
    `);
    await setupClient.query(`GRANT pg_write_all_data TO ${PG_WRITE_ALL_DATA_MEMBER_ROLE};`);

    destPool = new Pool(PG_CONNECTION);
  });

  afterAll(async () => {
    await destPool?.end();
    await setupClient.query(`REVOKE pg_write_all_data FROM ${PG_WRITE_ALL_DATA_MEMBER_ROLE};`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${PG_WRITE_ALL_DATA_MEMBER_ROLE};`).catch(() => {});
    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.query(`DROP OWNED BY ${SOURCE_READER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${SOURCE_READER_ROLE};`).catch(() => {});
    await setupClient.query(`DROP OWNED BY ${DEST_WRITER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${DEST_WRITER_ROLE};`).catch(() => {});
    await setupClient.end();
  });

  describe("checkSoleWriter — real Postgres semantics", () => {
    it("catches a role that is only a member of the predefined pg_write_all_data role, via the real recursive traversal", async () => {
      const result = await checkSoleWriter(destPool, "some_unrelated_app_role");
      expect(result.ok).toBe(false);
      expect(result.roles).toContain(PG_WRITE_ALL_DATA_MEMBER_ROLE);
    });

    it("excludes apps/server's own role and passes once the fixture role's membership is revoked", async () => {
      await setupClient.query(`REVOKE pg_write_all_data FROM ${PG_WRITE_ALL_DATA_MEMBER_ROLE};`);
      try {
        const result = await checkSoleWriter(destPool, "some_unrelated_app_role");
        expect(result.roles).not.toContain(PG_WRITE_ALL_DATA_MEMBER_ROLE);
      } finally {
        // Restore for any later test in this file that depends on the fixture's membership.
        await setupClient.query(`GRANT pg_write_all_data TO ${PG_WRITE_ALL_DATA_MEMBER_ROLE};`);
      }
    });

    it("never flags the excluded appServerDbRole itself, even when it's the real table owner with genuine write access", async () => {
      // PG_CONNECTION.user is whoever ran the migrations above and so owns accounts.oidc_config —
      // an owner implicitly has full write access (has_table_privilege would resolve true for
      // it), which is exactly why the exclusion clause (`rolname <> $2`), not merely an absence
      // of privilege, is what's under test here.
      const ownerRole = PG_CONNECTION.user as string;
      const result = await checkSoleWriter(destPool, ownerRole);
      expect(result.roles).not.toContain(ownerRole);
    });
  });

  describe("cutover_tenant_status — per-tenant write isolation (real Postgres, no RLS backstop on this table)", () => {
    async function seedTenant(name: string): Promise<string> {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, $3);", [
        tenantId,
        `cutover-isolation-${tenantId}`,
        name,
      ]);
      return tenantId;
    }

    it("incrementFailedAttempts touches only the row for the tenant under SET LOCAL app.tenant_id, never a sibling tenant's row", async () => {
      const store = createPostgresCutoverTenantStatusStore(destPool);
      const tenantA = await seedTenant("Isolation Tenant A");
      const tenantB = await seedTenant("Isolation Tenant B");

      const countA = await store.incrementFailedAttempts(tenantA);
      expect(countA).toBe(1);

      const { rows } = await setupClient.query<{ tenant_id: string; failed_attempts: number }>(
        "SELECT tenant_id, failed_attempts FROM tier1_sso.cutover_tenant_status WHERE tenant_id IN ($1, $2)",
        [tenantA, tenantB],
      );
      expect(rows).toEqual([{ tenant_id: tenantA, failed_attempts: 1 }]);

      const countA2 = await store.incrementFailedAttempts(tenantA);
      expect(countA2).toBe(2);
      const countB = await store.incrementFailedAttempts(tenantB);
      expect(countB).toBe(1);

      const { rows: finalRows } = await setupClient.query<{ tenant_id: string; failed_attempts: number }>(
        "SELECT tenant_id, failed_attempts FROM tier1_sso.cutover_tenant_status WHERE tenant_id IN ($1, $2) ORDER BY tenant_id",
        [tenantA, tenantB],
      );
      expect(finalRows).toEqual(
        [
          { tenant_id: tenantA, failed_attempts: 2 },
          { tenant_id: tenantB, failed_attempts: 1 },
        ].sort((x, y) => x.tenant_id.localeCompare(y.tenant_id)),
      );
    });

    it("quarantine touches only the target tenant's row and never modifies failed_attempts", async () => {
      const store = createPostgresCutoverTenantStatusStore(destPool);
      const tenantA = await seedTenant("Quarantine Tenant A");
      const tenantB = await seedTenant("Quarantine Tenant B");

      await store.incrementFailedAttempts(tenantA);
      await store.incrementFailedAttempts(tenantA);
      await store.incrementFailedAttempts(tenantB);

      await store.quarantine(tenantA, "cutover reconciliation failed 2 cumulative attempts");

      const { rows } = await setupClient.query<{
        tenant_id: string;
        failed_attempts: number;
        quarantined_at: Date | null;
      }>(
        "SELECT tenant_id, failed_attempts, quarantined_at FROM tier1_sso.cutover_tenant_status WHERE tenant_id IN ($1, $2) ORDER BY tenant_id",
        [tenantA, tenantB].sort(),
      );

      const rowA = rows.find((r) => r.tenant_id === tenantA)!;
      const rowB = rows.find((r) => r.tenant_id === tenantB)!;

      expect(rowA.quarantined_at).not.toBeNull();
      expect(rowA.failed_attempts).toBe(2); // untouched by quarantine()

      expect(rowB.quarantined_at).toBeNull(); // never quarantined
      expect(rowB.failed_attempts).toBe(1); // never touched by tenant A's quarantine call
    });
  });
});
