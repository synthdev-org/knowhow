// Integration tests for tools/contract-step-gate.ts (docs/rules/rule-testing.md rule 7 — real
// Postgres, dedicated test DB; plan-knowhow-phase-3.md Phase 5's own Tests subsection: "Integration
// (real Postgres): condition (b)'s live MAX(updated_at) query against real seeded rows;
// condition (d)'s live cross-repo query against a real knowhow-enterprise tier1_sso
// cutover_tenant_status table with a seeded quarantined row; the actual 0007 migration applied to
// a real (dedicated test) database, confirming the three tables and their resolver functions are
// genuinely gone afterward and every other accounts table/migration still applies cleanly around
// it").
//
// Same conventions tools/migrate-oidc-to-tier1-sso.integration.test.ts's own header comment
// already establishes: requires the `postgres` compose service up (POSTGRES_* env vars) and, for
// the tier1_sso-schema-dependent suites, the sibling `knowhow-enterprise` repo checked out
// alongside this one — this repo's own public CI must not require that private sibling repo to
// run, so the whole file's tier1_sso-dependent describe blocks skip themselves (with a console
// warning) when it's absent. The 0007-migration suite does NOT depend on knowhow-enterprise at
// all (it only touches accounts's own schema) and always runs.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createPostgresOldTableWatermarkReader,
  createPostgresQuarantinedTenantCounter,
  evaluateOldTablesQuiescentSinceCutover,
} from "./contract-step-gate.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_MIGRATIONS_DIR = path.join(CURRENT_DIR, "../packages/accounts/src/adapters/postgres/migrations");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const KNOWHOW_ENTERPRISE_ROOT = path.resolve(CURRENT_DIR, "../../knowhow-enterprise");
const TIER1_SSO_SCHEMA_PATH = path.join(KNOWHOW_ENTERPRISE_ROOT, "migrations/0001_tier1_sso_schema.sql");
const GRANT_ROLES_SQL_PATH = path.join(KNOWHOW_ENTERPRISE_ROOT, "sql/grant-migration-roles.sql");

const ENTERPRISE_PREREQS_AVAILABLE = existsSync(TIER1_SSO_SCHEMA_PATH) && existsSync(GRANT_ROLES_SQL_PATH);

if (!ENTERPRISE_PREREQS_AVAILABLE) {
  console.warn(
    "contract-step-gate.integration.test.ts: knowhow-enterprise not found at " +
      `${KNOWHOW_ENTERPRISE_ROOT} — skipping the tier1_sso-dependent suites (this repo's own public ` +
      "CI must not require the private sibling repo to run).",
  );
}

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const CONTRACT_STEP_MIGRATION_FILENAME = "0007_drop_accounts_oidc_tables.sql";

/** Applies tenancy's + accounts' real migrations. `includeContractStep: false` (the default)
 *  deliberately EXCLUDES 0007 — every test that needs the three old oidc_* tables to still exist
 *  (condition (b)/(d) live-query coverage, and the 0007 suite's own "before" state) applies
 *  0001-0006 only via this helper, then applies 0007 itself as an explicit, separate step so its
 *  effect is observable rather than folded invisibly into setup. */
async function applyAccountsAndTenancyMigrations(client: Client, options: { includeContractStep?: boolean } = {}): Promise<void> {
  await client.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
  const { rows: tenancyRows } = await client.query<{ exists: boolean }>(
    "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
  );
  if (!tenancyRows[0]?.exists) {
    await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
  }
  for (const filename of readdirSync(ACCOUNTS_MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => options.includeContractStep || f !== CONTRACT_STEP_MIGRATION_FILENAME)
    .sort()) {
    await client.query(readFileSync(path.join(ACCOUNTS_MIGRATIONS_DIR, filename), "utf-8"));
  }
}

// -----------------------------------------------------------------------------------------------
// Condition (b) — live MAX(updated_at)-style watermark query against real seeded rows.
// -----------------------------------------------------------------------------------------------

describe("condition (b) — live old-table watermark query (real Postgres)", () => {
  const setupClient = new Client(PG_CONNECTION);
  let pool: Pool;

  beforeAll(async () => {
    await setupClient.connect();
    await applyAccountsAndTenancyMigrations(setupClient);
    pool = new Pool(PG_CONNECTION);
  });

  afterAll(async () => {
    await pool?.end();
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.end();
  });

  it("reads null watermarks from genuinely empty tables", async () => {
    const reader = createPostgresOldTableWatermarkReader(pool);
    const watermarks = await reader();
    expect(watermarks).toEqual({
      oidcConfigMaxUpdatedAt: null,
      oidcIdentityMaxCreatedAt: null,
      oidcLoginAttemptMaxActivityAt: null,
    });
  });

  it("reads a real MAX(updated_at)/MAX(created_at)/MAX(GREATEST(created_at, consumed_at)) across seeded rows, and the gate correctly refuses when that activity is at/after a given cutover", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Watermark Tenant');", [
      tenantId,
      `watermark-${tenantId}`,
    ]);
    // Same seeding convention tools/migrate-oidc-to-tier1-sso.integration.test.ts's own
    // seedTenant() uses (setupClient's connecting POSTGRES_USER bypasses RLS entirely — same
    // reasoning that file's own beforeAll comment relies on).
    await setupClient.query(
      "INSERT INTO accounts.user (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, 'x', 'member');",
      [userId, tenantId, `watermark-${tenantId}@example.com`],
    );
    await setupClient.query(
      `INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
       VALUES ($1, 'https://idp.example.com', 'client-1', $2, 'example.com');`,
      [tenantId, Buffer.from([0])],
    );
    await setupClient.query("INSERT INTO accounts.oidc_identity (tenant_id, user_id, subject) VALUES ($1, $2, 'subject-1');", [
      tenantId,
      userId,
    ]);

    const reader = createPostgresOldTableWatermarkReader(pool);
    const watermarks = await reader();

    expect(watermarks.oidcConfigMaxUpdatedAt).toBeInstanceOf(Date);
    expect(watermarks.oidcIdentityMaxCreatedAt).toBeInstanceOf(Date);
    expect(watermarks.oidcLoginAttemptMaxActivityAt).toBeNull(); // never seeded — stays null.

    // A cutover set in the far future must show this activity as "before cutover" — passes.
    const farFutureCutover = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    expect(evaluateOldTablesQuiescentSinceCutover(watermarks, farFutureCutover).ok).toBe(true);

    // A cutover set in the past must show this real, just-inserted activity as "at/after
    // cutover" — refuses, proving the live query result actually round-trips into the decision.
    const pastCutover = new Date(Date.now() - 1000);
    const refused = evaluateOldTablesQuiescentSinceCutover(watermarks, pastCutover);
    expect(refused.ok).toBe(false);
    expect(refused.detail).toContain("accounts.oidc_config");
    expect(refused.detail).toContain("accounts.oidc_identity");
  });
});

// -----------------------------------------------------------------------------------------------
// Condition (d) — live cross-repo query against a real knowhow-enterprise tier1_sso schema.
// -----------------------------------------------------------------------------------------------

describe.skipIf(!ENTERPRISE_PREREQS_AVAILABLE)("condition (d) — live cross-repo cutover_tenant_status query (real Postgres)", () => {
  const setupClient = new Client(PG_CONNECTION);
  let pool: Pool;

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await applyAccountsAndTenancyMigrations(setupClient);
    await setupClient.query(readFileSync(TIER1_SSO_SCHEMA_PATH, "utf-8"));
    pool = new Pool(PG_CONNECTION);
  });

  afterAll(async () => {
    await pool?.end();
    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.end();
  });

  it("counts zero when no tenant is quarantined", async () => {
    const counter = createPostgresQuarantinedTenantCounter(pool);
    await expect(counter()).resolves.toBe(0);
  });

  it("the gate refuses while a real seeded row has a non-null quarantined_at, and passes once cleared (plan's own dedicated (d) case)", async () => {
    const tenantId = randomUUID();
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Quarantine Tenant');", [
      tenantId,
      `quarantine-${tenantId}`,
    ]);
    await setupClient.query(
      "INSERT INTO tier1_sso.cutover_tenant_status (tenant_id, failed_attempts, quarantined_at, quarantine_reason) VALUES ($1, 2, now(), 'reconciliation failed 2 cumulative attempts')",
      [tenantId],
    );

    const counter = createPostgresQuarantinedTenantCounter(pool);
    await expect(counter()).resolves.toBe(1);

    // Clearing the quarantine (mirrors knowhow-enterprise's own clear-quarantine CLI: only
    // quarantined_at/quarantine_reason, never failed_attempts — cutover-tier1-sso.ts's own header
    // comment, corrected-bug #5) must bring the count back to zero.
    await setupClient.query(
      "UPDATE tier1_sso.cutover_tenant_status SET quarantined_at = NULL, quarantine_reason = NULL WHERE tenant_id = $1",
      [tenantId],
    );
    await expect(counter()).resolves.toBe(0);
  });
});

// -----------------------------------------------------------------------------------------------
// The actual 0007 migration — applied to a real (dedicated test) database.
// -----------------------------------------------------------------------------------------------

describe("0007_drop_accounts_oidc_tables.sql — applied to real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();
    await applyAccountsAndTenancyMigrations(setupClient);
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.end();
  });

  it("drops all three oidc_* tables and their three resolver functions, and every other accounts table/migration still applies cleanly around it", async () => {
    // Sanity check: everything 0001-0006 created is really present before the drop, so the
    // "genuinely gone afterward" assertions below are proving something, not vacuously true.
    const before = await setupClient.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'accounts' AND table_name IN ('oidc_config', 'oidc_identity', 'oidc_login_attempt', 'user', 'session', 'invitation', 'password_reset')`,
    );
    const beforeNames = before.rows.map((r) => r.table_name).sort();
    expect(beforeNames).toEqual(["invitation", "oidc_config", "oidc_identity", "oidc_login_attempt", "password_reset", "session", "user"]);

    const beforeFunctions = await setupClient.query<{ proname: string }>(
      `SELECT proname FROM pg_proc JOIN pg_namespace ON pg_proc.pronamespace = pg_namespace.oid WHERE nspname = 'accounts' AND proname LIKE 'resolve_oidc%'`,
    );
    expect(beforeFunctions.rows.map((r) => r.proname).sort()).toEqual([
      "resolve_oidc_config_by_domain",
      "resolve_oidc_identity_by_subject",
      "resolve_oidc_login_attempt",
    ]);

    // Applying 0007 twice proves it's re-runnable (every statement is `IF EXISTS`), the same
    // idempotency discipline every other migration in this repo already follows.
    const migrationSql = readFileSync(path.join(ACCOUNTS_MIGRATIONS_DIR, "0007_drop_accounts_oidc_tables.sql"), "utf-8");
    await setupClient.query(migrationSql);
    await expect(setupClient.query(migrationSql)).resolves.toBeDefined();

    const afterTables = await setupClient.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'accounts' AND table_name IN ('oidc_config', 'oidc_identity', 'oidc_login_attempt', 'user', 'session', 'invitation', 'password_reset')`,
    );
    // The three oidc_* tables are genuinely gone; every other accounts table this task's own
    // scope boundary leaves untouched (user/session/invitation/password_reset) is still present.
    expect(afterTables.rows.map((r) => r.table_name).sort()).toEqual(["invitation", "password_reset", "session", "user"]);

    const afterFunctions = await setupClient.query<{ proname: string }>(
      `SELECT proname FROM pg_proc JOIN pg_namespace ON pg_proc.pronamespace = pg_namespace.oid WHERE nspname = 'accounts' AND proname LIKE 'resolve_oidc%'`,
    );
    expect(afterFunctions.rows).toEqual([]);

    // accounts.user's password_hash stays nullable (0006's own ALTER, never reverted by 0007) —
    // existing JIT-provisioned SSO users' rows must keep working after this drop.
    const passwordHashColumn = await setupClient.query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'accounts' AND table_name = 'user' AND column_name = 'password_hash'`,
    );
    expect(passwordHashColumn.rows[0]?.is_nullable).toBe("YES");
  });

  it("every other accounts migration still applies cleanly from scratch with 0007 present in the directory (fresh-clone ordering)", async () => {
    // A completely fresh run of the whole accounts migration set, 0001 through 0007 in filename
    // order, against a clean schema — proves 0007's presence doesn't break the normal
    // apply-every-pending-file-in-order flow apps/server/src/bootstrap/migrate.ts uses, for a
    // deployment that has never run any of these migrations before (e.g. a brand-new self-hosted
    // install that starts life already past this plan's contract step).
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    for (const filename of readdirSync(ACCOUNTS_MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await expect(setupClient.query(readFileSync(path.join(ACCOUNTS_MIGRATIONS_DIR, filename), "utf-8"))).resolves.toBeDefined();
    }

    const tables = await setupClient.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'accounts' AND table_name IN ('oidc_config', 'oidc_identity', 'oidc_login_attempt', 'user')`,
    );
    expect(tables.rows.map((r) => r.table_name).sort()).toEqual(["user"]);
  });
});
