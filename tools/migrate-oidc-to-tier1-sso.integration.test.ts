// Integration tests for tools/migrate-oidc-to-tier1-sso.ts (docs/rules/rule-testing.md rule 7 —
// real Postgres, dedicated test DB; plan-knowhow-phase-3.md's "Data migration script" bullet's
// own enumerated test list). Requires the `postgres` compose service up (POSTGRES_* env vars —
// same convention every other *.integration.test.ts file in this repo already uses) and, for the
// role-scope suite specifically, the sibling `knowhow-enterprise` repo checked out alongside this
// one (see ENTERPRISE_PREREQS_AVAILABLE below).
//
// Schema setup note: this file applies TWO repos' migrations to the same test database —
// accounts/'s own (packages/accounts/src/adapters/postgres/migrations/*.sql, read from this
// repo, same convention pg-oidc-config-repository.integration.test.ts already uses) and
// knowhow-enterprise's tier1_sso schema (migrations/0001_tier1_sso_schema.sql, read from the
// sibling repo on disk — a real filesystem dependency on knowhow-enterprise being checked out at
// ../../knowhow-enterprise relative to this file, exactly as this task's own scope note describes
// it as an already-built prerequisite). Both accounts/oidc_config.updated_at's FK
// tier1_sso.oidc_identity.user_id -> accounts.user(id) and grant-migration-roles.sql's
// SELECT/INSERT/UPDATE grants only make sense with both schemas in the SAME physical database —
// this is also independent confirmation that "same physical Postgres instance" in the plan means
// the same *database*, not merely the same server (a cross-database FK cannot exist in Postgres).
//
// Role-scope tests specifically re-read knowhow-enterprise/sql/grant-migration-roles.sql and
// verify-migration-roles.sql from disk (not a hand-copied substitute) per the plan's own explicit
// instruction: "run this against the ACTUAL checked-in role-creation SQL... so the role SQL and
// its test never drift apart." If the sibling repo isn't present (a contributor without private
// repo access, or a CI job that only checks out knowhow), the whole describe block below skips
// itself with a clear console warning rather than hard-failing — knowhow's own public CI must not
// require a private sibling repo to pass.

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { decryptAes256Gcm, encryptAes256Gcm } from "@knowhow/crypto";

import {
  DEST_WRITER_ROLE,
  SOURCE_READER_ROLE,
  migrateTenant,
  reconcileTenant,
  runMigration,
  withRoleScopedTenantTransaction,
  type MigrationKeys,
} from "./migrate-oidc-to-tier1-sso.js";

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
    "migrate-oidc-to-tier1-sso.integration.test.ts: knowhow-enterprise not found at " +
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

function testKeys(): MigrationKeys {
  return { sourceKey: randomBytes(32), destKey: randomBytes(32) };
}

describe.skipIf(!ENTERPRISE_PREREQS_AVAILABLE)("tools/migrate-oidc-to-tier1-sso — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  let sourcePool: Pool;
  let destPool: Pool;

  beforeAll(async () => {
    await setupClient.connect();

    // Fresh schemas every run (idempotency across repeated local runs — same convention as
    // pg-oidc-config-repository.integration.test.ts's own beforeAll).
    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");

    const { rows: tenancyRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }

    // accounts/'s own real, tracked migrations — the actual source schema this script reads.
    // Excludes 0007_drop_accounts_oidc_tables.sql (plan-knowhow-phase-3.md Phase 5's contract
    // step, tools/contract-step-gate.ts) deliberately — this suite migrates FROM the three
    // oidc_* tables this file's own migrateTenant/reconcileTenant read; applying that later,
    // gated drop here would remove the very source schema under test.
    for (const filename of readdirSync(ACCOUNTS_MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .filter((f) => f !== "0007_drop_accounts_oidc_tables.sql")
      .sort()) {
      await setupClient.query(readFileSync(path.join(ACCOUNTS_MIGRATIONS_DIR, filename), "utf-8"));
    }

    // knowhow-enterprise's real, checked-in tier1_sso schema — read from the sibling repo, not a
    // hand-copied duplicate (this file's own header comment).
    await setupClient.query(readFileSync(TIER1_SSO_SCHEMA_PATH, "utf-8"));

    // The real, checked-in role-creation SQL. Running this grants both NOLOGIN roles to
    // CURRENT_USER — i.e. to the very POSTGRES_USER this suite's own pools connect as below — so
    // this test can `SET LOCAL ROLE <role>` successfully without needing a second, separately
    // provisioned login credential (see grant-migration-roles.sql's own header comment on why
    // this membership step is required before SET ROLE can do anything).
    await setupClient.query(readFileSync(GRANT_ROLES_SQL_PATH, "utf-8"));

    sourcePool = new Pool(PG_CONNECTION);
    destPool = new Pool(PG_CONNECTION);
  });

  afterAll(async () => {
    await sourcePool?.end();
    await destPool?.end();
    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    // Best-effort role cleanup — CREATE ROLE/GRANT in grant-migration-roles.sql are idempotent
    // regardless, so a failure here doesn't threaten a later run's correctness.
    await setupClient.query(`DROP OWNED BY ${SOURCE_READER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${SOURCE_READER_ROLE};`).catch(() => {});
    await setupClient.query(`DROP OWNED BY ${DEST_WRITER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${DEST_WRITER_ROLE};`).catch(() => {});
    await setupClient.end();
  });

  /** Inserts a real, self-consistent fixture: one tenant, one accounts.user (for
   *  oidc_identity's FK), one oidc_config row (ciphertext encrypted under `keys.sourceKey`), one
   *  oidc_identity row, one oidc_login_attempt row. Returns the ids needed to assert against. */
  async function seedTenant(keys: MigrationKeys, plaintext: string) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const configId = randomUUID();
    const identityId = randomUUID();
    const loginAttemptId = randomUUID();
    const subject = `subject-${tenantId}`;

    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, $3);", [
      tenantId,
      `migrate-test-${tenantId}`,
      "Migrate Test Tenant",
    ]);
    await setupClient.query(
      "INSERT INTO accounts.user (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, 'x', 'member');",
      [userId, tenantId, `user-${tenantId}@example.com`],
    );
    const ciphertext = encryptAes256Gcm(keys.sourceKey, plaintext);
    await setupClient.query(
      `INSERT INTO accounts.oidc_config
         (id, tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
       VALUES ($1, $2, 'https://idp.example.com', 'client-1', $3, 'example.com');`,
      [configId, tenantId, ciphertext],
    );
    await setupClient.query(
      "INSERT INTO accounts.oidc_identity (id, tenant_id, user_id, subject) VALUES ($1, $2, $3, $4);",
      [identityId, tenantId, userId, subject],
    );
    await setupClient.query(
      `INSERT INTO accounts.oidc_login_attempt
         (id, tenant_id, state_hash, pkce_verifier, expires_at)
       VALUES ($1, $2, $3, 'verifier', now() + interval '10 minutes');`,
      [loginAttemptId, tenantId, Buffer.from(`state-${tenantId}`)],
    );

    return { tenantId, userId, configId, identityId, loginAttemptId, subject };
  }

  describe("migrateTenant — encryption key rotation round-trip fidelity", () => {
    it("the destination's ciphertext decrypts under the NEW key to the exact original plaintext", async () => {
      const keys = testKeys();
      const plaintext = "correct horse battery staple";
      const { tenantId, configId } = await seedTenant(keys, plaintext);

      await migrateTenant(sourcePool, destPool, tenantId, keys);

      const { rows } = await setupClient.query<{ client_secret_ciphertext: Buffer }>(
        "SELECT client_secret_ciphertext FROM tier1_sso.oidc_config WHERE id = $1",
        [configId],
      );
      expect(rows).toHaveLength(1);
      const destCiphertext = rows[0]!.client_secret_ciphertext;

      // Distinct claim from checksum equality: ciphertext necessarily differs (new key, new
      // random nonce) even though the underlying plaintext round-trips correctly.
      const { rows: sourceRows } = await setupClient.query<{ client_secret_ciphertext: Buffer }>(
        "SELECT client_secret_ciphertext FROM accounts.oidc_config WHERE id = $1",
        [configId],
      );
      expect(destCiphertext.equals(sourceRows[0]!.client_secret_ciphertext)).toBe(false);

      const decrypted = decryptAes256Gcm(keys.destKey, destCiphertext);
      expect(decrypted).toBe(plaintext);
    });
  });

  describe("migrateTenant — basic correctness", () => {
    it("copies every public field of every row for the tenant, and reconciliation reports ok", async () => {
      const keys = testKeys();
      const { tenantId, configId, userId, subject } = await seedTenant(keys, "another-secret");

      const counts = await migrateTenant(sourcePool, destPool, tenantId, keys);
      expect(counts).toEqual({ oidc_config: 1, oidc_identity: 1, oidc_login_attempt: 1 });

      const { rows: configRows } = await setupClient.query(
        "SELECT issuer, client_id, allowed_email_domain, status FROM tier1_sso.oidc_config WHERE id = $1",
        [configId],
      );
      expect(configRows[0]).toMatchObject({
        issuer: "https://idp.example.com",
        client_id: "client-1",
        allowed_email_domain: "example.com",
        status: "active",
      });

      const { rows: identityRows } = await setupClient.query(
        "SELECT user_id, subject FROM tier1_sso.oidc_identity WHERE tenant_id = $1",
        [tenantId],
      );
      expect(identityRows).toEqual([{ user_id: userId, subject }]);

      const result = await reconcileTenant(sourcePool, destPool, tenantId);
      expect(result.ok).toBe(true);
      expect(result.tables.oidc_config).toMatchObject({ sourceCount: 1, destCount: 1, countsMatch: true, checksumsMatch: true });
      expect(result.tables.oidc_identity).toMatchObject({ sourceCount: 1, destCount: 1, countsMatch: true, checksumsMatch: true });
      expect(result.tables.oidc_login_attempt).toMatchObject({ sourceCount: 1, destCount: 1, countsMatch: true, checksumsMatch: true });
    });
  });

  describe("migrateTenant — idempotency", () => {
    it("running twice against the same source data causes no duplication or corruption", async () => {
      const keys = testKeys();
      const { tenantId, configId } = await seedTenant(keys, "idempotent-secret");

      const firstRun = await migrateTenant(sourcePool, destPool, tenantId, keys);
      const secondRun = await migrateTenant(sourcePool, destPool, tenantId, keys);

      // Second run's watermark-filtered SELECT finds nothing new (the destination's own
      // updated_at/created_at already covers everything) — proving the upsert path, not a
      // blind re-insert, is what happened the first time.
      expect(firstRun).toEqual({ oidc_config: 1, oidc_identity: 1, oidc_login_attempt: 1 });
      expect(secondRun).toEqual({ oidc_config: 0, oidc_identity: 0, oidc_login_attempt: 0 });

      const { rows: countRows } = await setupClient.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM tier1_sso.oidc_config WHERE id = $1",
        [configId],
      );
      expect(countRows[0]?.count).toBe("1");

      const result = await reconcileTenant(sourcePool, destPool, tenantId);
      expect(result.ok).toBe(true);
    });

    it("an UPDATE_SQL-mutable field (oidc_login_attempt.consumed_at) picked up by a later run overwrites, not duplicates", async () => {
      const keys = testKeys();
      const { tenantId, loginAttemptId } = await seedTenant(keys, "consume-me");

      await migrateTenant(sourcePool, destPool, tenantId, keys);

      await setupClient.query("UPDATE accounts.oidc_login_attempt SET consumed_at = now() WHERE id = $1", [loginAttemptId]);

      const secondRun = await migrateTenant(sourcePool, destPool, tenantId, keys);
      expect(secondRun.oidc_login_attempt).toBe(1);

      const { rows } = await setupClient.query<{ count: string; consumed_at: Date | null }>(
        "SELECT count(*)::text AS count FROM tier1_sso.oidc_login_attempt WHERE id = $1 GROUP BY consumed_at",
        [loginAttemptId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.count).toBe("1");
      expect(rows[0]?.consumed_at).not.toBeNull();
    });
  });

  describe("sequential per-tenant transactions — no SET LOCAL app.tenant_id leakage", () => {
    it("a second tenant's transaction on a reused physical connection never sees the first tenant's scope", async () => {
      // max: 1 forces the pool to hand back the SAME physical connection for tenant B's
      // transaction that tenant A's transaction just used — the exact scenario
      // spec-tenancy.md's connection-reuse warning is about.
      const singleConnSourcePool = new Pool({ ...PG_CONNECTION, max: 1 });
      const singleConnDestPool = new Pool({ ...PG_CONNECTION, max: 1 });

      try {
        const keys = testKeys();
        const tenantA = await seedTenant(keys, "tenant-a-secret");
        const tenantB = await seedTenant(keys, "tenant-b-secret");

        await migrateTenant(singleConnSourcePool, singleConnDestPool, tenantA.tenantId, keys);

        // Before tenant B's own migration runs, directly probe: on this same (necessarily
        // reused, max:1) connection, freshly BEGIN a transaction, SET LOCAL ROLE, but do NOT yet
        // set app.tenant_id — the GUC must not still be carrying tenant A's value forward.
        await withRoleScopedTenantTransaction(singleConnDestPool, DEST_WRITER_ROLE, tenantB.tenantId, async (client) => {
          // withRoleScopedTenantTransaction already set app.tenant_id to tenant B here — assert
          // it reads back as tenant B, not tenant A, proving the SET LOCAL from tenant A's
          // committed transaction did not leak forward.
          const { rows } = await client.query<{ tenant_id: string }>("SELECT current_setting('app.tenant_id') AS tenant_id");
          expect(rows[0]?.tenant_id).toBe(tenantB.tenantId);
        });

        await migrateTenant(singleConnSourcePool, singleConnDestPool, tenantB.tenantId, keys);

        const reconA = await reconcileTenant(singleConnSourcePool, singleConnDestPool, tenantA.tenantId);
        const reconB = await reconcileTenant(singleConnSourcePool, singleConnDestPool, tenantB.tenantId);
        expect(reconA.ok).toBe(true);
        expect(reconB.ok).toBe(true);

        // Each tenant's destination rows are scoped to exactly that tenant — a leak would show
        // up here as tenant B's oidc_config row carrying tenant A's id or vice versa.
        const { rows: configRows } = await setupClient.query<{ tenant_id: string; issuer: string }>(
          "SELECT tenant_id, issuer FROM tier1_sso.oidc_config WHERE tenant_id IN ($1, $2) ORDER BY tenant_id",
          [tenantA.tenantId, tenantB.tenantId],
        );
        expect(configRows.map((r) => r.tenant_id).sort()).toEqual([tenantA.tenantId, tenantB.tenantId].sort());
      } finally {
        await singleConnSourcePool.end();
        await singleConnDestPool.end();
      }
    });
  });

  describe("reconcileTenant — actually detects a corrupted destination row", () => {
    it("fails (ok: false) when a destination row is tampered with after a clean migration", async () => {
      const keys = testKeys();
      const { tenantId, configId } = await seedTenant(keys, "tamper-me");

      await migrateTenant(sourcePool, destPool, tenantId, keys);
      const clean = await reconcileTenant(sourcePool, destPool, tenantId);
      expect(clean.ok).toBe(true);

      await setupClient.query("UPDATE tier1_sso.oidc_config SET issuer = 'https://tampered.example.com' WHERE id = $1", [
        configId,
      ]);

      const tampered = await reconcileTenant(sourcePool, destPool, tenantId);
      expect(tampered.ok).toBe(false);
      expect(tampered.tables.oidc_config).toMatchObject({ countsMatch: true, checksumsMatch: false, ok: false });
      // The other two tables are untouched and must still report clean — a corruption in one
      // table must not be reported as a blanket failure across all of them.
      expect(tampered.tables.oidc_identity.ok).toBe(true);
      expect(tampered.tables.oidc_login_attempt.ok).toBe(true);
    });

    it("also fails on a row-count mismatch (a destination row deleted out-of-band)", async () => {
      const keys = testKeys();
      const { tenantId, identityId } = await seedTenant(keys, "delete-me");

      await migrateTenant(sourcePool, destPool, tenantId, keys);
      await setupClient.query("DELETE FROM tier1_sso.oidc_identity WHERE id = $1", [identityId]);

      const result = await reconcileTenant(sourcePool, destPool, tenantId);
      expect(result.ok).toBe(false);
      expect(result.tables.oidc_identity).toMatchObject({ sourceCount: 1, destCount: 0, countsMatch: false, ok: false });
    });
  });

  describe("runMigration — per-tenant failure isolation", () => {
    it("one tenant's undecryptable ciphertext does not block a different tenant's successful migration in the same run", async () => {
      const keys = testKeys();
      const goodTenant = await seedTenant(keys, "good-secret");

      // A second tenant whose ciphertext was NOT encrypted under keys.sourceKey — decrypting it
      // will fail (GCM auth-tag check), simulating a real corrupt/incompatible row.
      const badTenantId = randomUUID();
      const badUserId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Bad Tenant');", [
        badTenantId,
        `migrate-bad-${badTenantId}`,
      ]);
      await setupClient.query(
        "INSERT INTO accounts.user (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, 'x', 'member');",
        [badUserId, badTenantId, `bad-${badTenantId}@example.com`],
      );
      await setupClient.query(
        `INSERT INTO accounts.oidc_config
           (id, tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
         VALUES ($1, $2, 'https://idp.example.com', 'client-1', $3, 'example.com');`,
        [randomUUID(), badTenantId, Buffer.from("not-valid-gcm-ciphertext-bytes-at-all")],
      );

      const summary = await runMigration({
        sourcePool,
        destPool,
        tenantIds: [goodTenant.tenantId, badTenantId],
        keys,
        operator: "test-operator",
        mode: "migrate",
      });

      expect(summary.migrated.map((m) => m.tenantId)).toEqual([goodTenant.tenantId]);
      expect(summary.failed.map((f) => f.tenantId)).toEqual([badTenantId]);
      expect(summary.failed[0]?.error).toMatch(/client_secret_ciphertext decrypt failed/);
      // No plaintext/ciphertext/key bytes anywhere in the reported error string.
      expect(summary.failed[0]?.error).not.toMatch(/good-secret/);

      const goodRecon = summary.reconciliation.find((r) => r.tenantId === goodTenant.tenantId);
      const badRecon = summary.reconciliation.find((r) => r.tenantId === badTenantId);
      expect(goodRecon?.ok).toBe(true);
      expect(badRecon?.ok).toBe(false); // nothing was copied for the bad tenant — reconciliation is the backstop that notices.
      expect(summary.exitCode).toBe(1); // one mismatch is enough to fail the whole run's exit code.
    });
  });

  describe("runMigration — audit trail", () => {
    it("logs a structured start/completion event naming the operator and every tenant touched", async () => {
      const keys = testKeys();
      const { tenantId } = await seedTenant(keys, "audit-secret");
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      try {
        await runMigration({
          sourcePool,
          destPool,
          tenantIds: [tenantId],
          keys,
          operator: "andy.beak",
          mode: "migrate",
        });

        const events = logSpy.mock.calls.map(([line]) => JSON.parse(line as string));
        const started = events.find((e) => e.event === "tier1_migration_run_started");
        const completed = events.find((e) => e.event === "tier1_migration_run_completed");

        expect(started).toMatchObject({ operator: "andy.beak", mode: "migrate", tenantIds: [tenantId] });
        expect(completed).toMatchObject({ operator: "andy.beak", tenantsTouched: [tenantId], exitCode: 0 });
        expect(typeof started.ts).toBe("string");
        expect(Number.isNaN(new Date(started.ts).getTime())).toBe(false);

        // No secret material anywhere in any logged line.
        const serialized = JSON.stringify(events);
        expect(serialized).not.toMatch(/audit-secret/);
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  describe("--reconcile-only mode (runMigration mode: 'reconcile-only')", () => {
    it("runs reconciliation without copying, and reports a mismatch for a never-migrated tenant", async () => {
      const keys = testKeys();
      const { tenantId } = await seedTenant(keys, "reconcile-only-secret");

      const summary = await runMigration({
        sourcePool,
        destPool,
        tenantIds: [tenantId],
        keys,
        operator: "test-operator",
        mode: "reconcile-only",
      });

      expect(summary.migrated).toEqual([]);
      expect(summary.reconciliation[0]).toMatchObject({ tenantId, ok: false });
      expect(summary.exitCode).toBe(1);

      const { rows } = await setupClient.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM tier1_sso.oidc_config WHERE tenant_id = $1",
        [tenantId],
      );
      expect(rows[0]?.count).toBe("0"); // reconcile-only never wrote anything.
    });
  });

  describe("real, checked-in role SQL — least-privilege scope (grant-migration-roles.sql / verify-migration-roles.sql)", () => {
    it("verify-migration-roles.sql's own grants_ok check passes against the real grant-migration-roles.sql this repo just applied", async () => {
      const { rows } = await setupClient.query<{ grants_ok: boolean }>(readFileSync(VERIFY_ROLES_SQL_PATH, "utf-8"));
      expect(rows[0]?.grants_ok).toBe(true);
    });

    it("the source reader role can SELECT the three accounts tables it was granted, but not INSERT/DELETE on them", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Role Scope Tenant');", [
        tenantId,
        `role-scope-${tenantId}`,
      ]);

      await withRoleScopedTenantTransaction(sourcePool, SOURCE_READER_ROLE, tenantId, async (client) => {
        await expect(client.query("SELECT * FROM accounts.oidc_config WHERE tenant_id = $1", [tenantId])).resolves.toBeDefined();
        await expect(
          client.query(
            "INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain) VALUES ($1, 'x', 'x', '\\x00'::bytea, 'x.com')",
            [tenantId],
          ),
        ).rejects.toThrow(/permission denied/);
      });
    });

    it("the source reader role cannot read accounts.user or tenancy.tenant — its grant is exactly the three named tables, not the whole schema", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Scope Boundary Tenant');", [
        tenantId,
        `scope-boundary-${tenantId}`,
      ]);

      await withRoleScopedTenantTransaction(sourcePool, SOURCE_READER_ROLE, tenantId, async (client) => {
        await expect(client.query("SELECT * FROM accounts.user LIMIT 1")).rejects.toThrow(/permission denied/);
      });

      // tenancy.tenant has no RLS policy at all (it's the registry itself, not tenant-scoped
      // data — packages/tenancy/.../0001_create_tenant.sql's own header comment), so the
      // relevant check here is the GRANT, not RLS: this role was never given USAGE on any schema
      // but `accounts`, so an attempt even at `tenancy.tenant` (a table it wasn't granted at all)
      // must fail on the grant itself.
      const client = await sourcePool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL ROLE ${SOURCE_READER_ROLE}`);
        await expect(client.query("SELECT * FROM tenancy.tenant LIMIT 1")).rejects.toThrow(/permission denied/);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    });

    it("the destination writer role can SELECT/INSERT/UPDATE its four tier1_sso tables but not DELETE, and cannot touch accounts.* at all", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Writer Scope Tenant');", [
        tenantId,
        `writer-scope-${tenantId}`,
      ]);

      // Each assertion below runs in its OWN transaction: once a statement fails inside a
      // Postgres transaction, that whole transaction is aborted and every subsequent statement
      // fails with "current transaction is aborted" regardless of its own merits — asserting
      // three distinct permission boundaries requires three distinct transactions, not one.
      await withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (client) => {
        await expect(
          client.query(
            "INSERT INTO tier1_sso.cutover_tenant_status (tenant_id, failed_attempts) VALUES ($1, 0)",
            [tenantId],
          ),
        ).resolves.toBeDefined();
      });
      await withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (client) => {
        await expect(
          client.query("DELETE FROM tier1_sso.cutover_tenant_status WHERE tenant_id = $1", [tenantId]),
        ).rejects.toThrow(/permission denied/);
      });
      await withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (client) => {
        await expect(client.query("SELECT * FROM accounts.oidc_config WHERE tenant_id = $1", [tenantId])).rejects.toThrow(
          /permission denied|does not exist/,
        );
      });
    });
  });
});
