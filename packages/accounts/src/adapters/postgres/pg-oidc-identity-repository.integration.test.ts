// Integration test for PgOidcIdentityRepository (docs/rules/rule-testing.md
// rule 7; plan-sso-delivery.md Phase 4 Tests — "a Postgres integration test
// for oidc_identity's RLS and the nullable-password_hash migration not
// breaking any existing row"). Real dependency only — connects to the actual
// compose Postgres container, applies accounts/'s OWN real migration files
// verbatim, same convention as pg-oidc-config-repository.integration.test.ts.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import { EmailAlreadyInUseError } from "../../domain/errors.js";
import type { NewUser } from "../../domain/user.js";
import { PgOidcIdentityRepository } from "./pg-oidc-identity-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const ROLE = "accounts_oidc_identity_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

describe("accounts/adapters/postgres — PgOidcIdentityRepository — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    await setupClient.connect();

    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");

    const { rows: tenancyTenantRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await setupClient.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Oidc Identity Test Tenant A'), ($3, $4, 'Oidc Identity Test Tenant B');",
      [tenantA, `oidc-identity-test-tenant-a-${tenantA}`, tenantB, `oidc-identity-test-tenant-b-${tenantB}`],
    );

    // Every accounts/ migration, applied verbatim in filename order — this
    // is what actually proves 0006's `ALTER COLUMN password_hash DROP NOT
    // NULL` and the new tables/functions apply cleanly on top of every
    // prior migration.
    for (const filename of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await setupClient.query(readFileSync(path.join(MIGRATIONS_DIR, filename), "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT USAGE ON SCHEMA accounts TO ${ROLE};`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE ON accounts.oidc_identity TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates accounts.oidc_identity with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'oidc_identity' AND relnamespace = 'accounts'::regnamespace;`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });

    it("accounts.user.password_hash is nullable (Phase 4's migration), and every EXISTING row (inserted with a real hash) is unaffected", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Nullable Check Tenant');", [
        tenantId,
        `nullable-check-${tenantId}`,
      ]);
      await setupClient.query(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, 'a-real-hash', 'member');",
        [tenantId, `existing-${tenantId}@acme.test`],
      );

      const { rows } = await setupClient.query<{ password_hash: string | null }>(
        "SELECT password_hash FROM accounts.user WHERE tenant_id = $1;",
        [tenantId],
      );
      expect(rows[0]?.password_hash).toBe("a-real-hash");

      const { rows: columnRows } = await setupClient.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'accounts' AND table_name = 'user' AND column_name = 'password_hash';`,
      );
      expect(columnRows[0]?.is_nullable).toBe("YES");
    });
  });

  describe("PgOidcIdentityRepository — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const repository = new PgOidcIdentityRepository(pool, pool);

    afterAll(async () => {
      await pool.end();
    });

    it("R10: provisionUser creates accounts.user (passwordHash NULL) and accounts.oidc_identity atomically, then findBySubject resolves it", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Provision Tenant');", [
        tenantId,
        `provision-${tenantId}`,
      ]);

      const newUser: NewUser = { tenantId, email: `jit-${tenantId}@acme.test`, passwordHash: null, role: "member" };
      const { user, identity } = await repository.provisionUser(newUser, "sub-1");

      expect(user).toMatchObject({ tenantId, email: newUser.email, passwordHash: null, role: "member", status: "active" });
      expect(identity).toMatchObject({ tenantId, userId: user.id, subject: "sub-1" });

      const resolved = await repository.findBySubject(tenantId, "sub-1");
      expect(resolved).toEqual(identity);
    });

    it("findBySubject returns null for an unknown subject", async () => {
      const resolved = await repository.findBySubject(randomUUID(), "no-such-subject");
      expect(resolved).toBeNull();
    });

    it("R3-style UNIQUE(tenant_id, subject): a second provisionUser for the same (tenant, subject) pair throws typed, not a raw pg error", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Dup Identity Tenant');", [
        tenantId,
        `dup-identity-${tenantId}`,
      ]);
      const email1 = `first-${tenantId}@acme.test`;
      const email2 = `second-${tenantId}@acme.test`;
      await repository.provisionUser({ tenantId, email: email1, passwordHash: null, role: "member" }, "sub-dup");

      await expect(
        repository.provisionUser({ tenantId, email: email2, passwordHash: null, role: "member" }, "sub-dup"),
      ).rejects.toBeInstanceOf(EmailAlreadyInUseError);
    });

    it("R10/Reliability: a mid-transaction failure (accounts.user insert succeeds, accounts.oidc_identity insert then conflicts) leaves no orphaned accounts.user row — the transaction actually rolls back, not just throws", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Atomicity Tenant');", [
        tenantId,
        `atomicity-${tenantId}`,
      ]);
      const firstEmail = `atomicity-first-${tenantId}@acme.test`;
      const orphanCandidateEmail = `atomicity-orphan-candidate-${tenantId}@acme.test`;
      await repository.provisionUser({ tenantId, email: firstEmail, passwordHash: null, role: "member" }, "sub-atomicity");

      // orphanCandidateEmail is unique, so the accounts.user INSERT inside
      // this call succeeds; the accounts.oidc_identity INSERT that follows
      // it, in the SAME transaction, then fails on UNIQUE(tenant_id,
      // subject) — proving BEGIN/COMMIT/ROLLBACK genuinely rolls back the
      // already-succeeded user insert, not merely that the caller sees a
      // typed error while a partial row silently persists.
      await expect(
        repository.provisionUser(
          { tenantId, email: orphanCandidateEmail, passwordHash: null, role: "member" },
          "sub-atomicity",
        ),
      ).rejects.toBeInstanceOf(EmailAlreadyInUseError);

      const { rows } = await setupClient.query<{ id: string }>("SELECT id FROM accounts.user WHERE email = $1;", [
        orphanCandidateEmail,
      ]);
      expect(rows).toHaveLength(0);
    });

    it("provisionUser stamps identity.createdAt with a genuine, parseable ISO-8601 timestamp (not just any truthy value)", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Timestamp Tenant');", [
        tenantId,
        `timestamp-${tenantId}`,
      ]);
      const before = Date.now();

      const { identity } = await repository.provisionUser(
        { tenantId, email: `timestamp-${tenantId}@acme.test`, passwordHash: null, role: "member" },
        "sub-timestamp",
      );

      const after = Date.now();
      expect(typeof identity.createdAt).toBe("string");
      const createdAtMs = new Date(identity.createdAt).getTime();
      expect(Number.isNaN(createdAtMs)).toBe(false);
      expect(createdAtMs).toBeGreaterThanOrEqual(before - 1000);
      expect(createdAtMs).toBeLessThanOrEqual(after + 1000);
    });

    it("provisionUser on a non-existent tenant surfaces the raw foreign-key-violation error, NOT EmailAlreadyInUseError (proves the unique-violation catch guard actually discriminates by error code)", async () => {
      const nonExistentTenantId = randomUUID();
      const attempt = repository.provisionUser(
        { tenantId: nonExistentTenantId, email: `fk-${nonExistentTenantId}@acme.test`, passwordHash: null, role: "member" },
        "sub-fk-violation",
      );

      await expect(attempt).rejects.not.toBeInstanceOf(EmailAlreadyInUseError);
      await expect(attempt).rejects.toThrow(/violates foreign key constraint/);
    });

    it("ON DELETE CASCADE: deleting the linked accounts.user row also deletes its accounts.oidc_identity row", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Cascade Tenant');", [
        tenantId,
        `cascade-${tenantId}`,
      ]);
      const { user } = await repository.provisionUser(
        { tenantId, email: `cascade-${tenantId}@acme.test`, passwordHash: null, role: "member" },
        "sub-cascade",
      );

      await setupClient.query("DELETE FROM accounts.user WHERE id = $1;", [user.id]);

      const resolved = await repository.findBySubject(tenantId, "sub-cascade");
      expect(resolved).toBeNull();
    });

    // Both `if (!userRow) throw ...` and `if (!identityRow) throw ...` inside
    // provisionUser are defensive code a plain `INSERT ... RETURNING` can
    // never trigger on its own (see the identical note in
    // pg-oidc-config-repository.integration.test.ts). Real (not mocked —
    // rule-testing.md rule 7) BEFORE INSERT triggers that RETURN NULL for a
    // sentinel value are what genuinely exercise each branch.
    describe("provisionUser's defensive no-row guards — real Postgres BEFORE INSERT trigger suppression", () => {
      const sentinelUserEmailDomain = "@suppress-user-insert.sentinel.test";
      const sentinelIdentitySubject = "suppress-identity-insert-sentinel";

      beforeAll(async () => {
        await setupClient.query(`
          CREATE OR REPLACE FUNCTION accounts.suppress_user_test_insert() RETURNS TRIGGER AS $$
          BEGIN
            IF NEW.email LIKE '%${sentinelUserEmailDomain}' THEN
              RETURN NULL;
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await setupClient.query(`
          CREATE TRIGGER suppress_user_test_insert_trigger
          BEFORE INSERT ON accounts.user
          FOR EACH ROW EXECUTE FUNCTION accounts.suppress_user_test_insert();
        `);
        await setupClient.query(`
          CREATE OR REPLACE FUNCTION accounts.suppress_oidc_identity_test_insert() RETURNS TRIGGER AS $$
          BEGIN
            IF NEW.subject = '${sentinelIdentitySubject}' THEN
              RETURN NULL;
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await setupClient.query(`
          CREATE TRIGGER suppress_oidc_identity_test_insert_trigger
          BEFORE INSERT ON accounts.oidc_identity
          FOR EACH ROW EXECUTE FUNCTION accounts.suppress_oidc_identity_test_insert();
        `);
      });

      afterAll(async () => {
        await setupClient.query("DROP TRIGGER IF EXISTS suppress_user_test_insert_trigger ON accounts.user;");
        await setupClient.query("DROP FUNCTION IF EXISTS accounts.suppress_user_test_insert();");
        await setupClient.query(
          "DROP TRIGGER IF EXISTS suppress_oidc_identity_test_insert_trigger ON accounts.oidc_identity;",
        );
        await setupClient.query("DROP FUNCTION IF EXISTS accounts.suppress_oidc_identity_test_insert();");
      });

      it("provisionUser throws a generic Error when the accounts.user INSERT...RETURNING genuinely yields no row", async () => {
        const tenantId = randomUUID();
        await setupClient.query(
          "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Suppressed User Insert Tenant');",
          [tenantId, `suppressed-user-insert-${tenantId}`],
        );

        await expect(
          repository.provisionUser(
            { tenantId, email: `jit-${tenantId}${sentinelUserEmailDomain}`, passwordHash: null, role: "member" },
            "sub-suppressed-user",
          ),
        ).rejects.toThrow("accounts.user insert (JIT provisioning) returned no row");
      });

      it("provisionUser throws a generic Error when the accounts.oidc_identity INSERT...RETURNING genuinely yields no row (the accounts.user insert still succeeds, then rolls back)", async () => {
        const tenantId = randomUUID();
        await setupClient.query(
          "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Suppressed Identity Insert Tenant');",
          [tenantId, `suppressed-identity-insert-${tenantId}`],
        );

        await expect(
          repository.provisionUser(
            { tenantId, email: `jit-${tenantId}@acme.test`, passwordHash: null, role: "member" },
            sentinelIdentitySubject,
          ),
        ).rejects.toThrow("accounts.oidc_identity insert (JIT provisioning) returned no row");

        const { rows } = await setupClient.query<{ id: string }>("SELECT id FROM accounts.user WHERE tenant_id = $1;", [
          tenantId,
        ]);
        expect(rows).toHaveLength(0);
      });
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    let userAId = "";
    let userBId = "";

    beforeAll(async () => {
      const { rows: rowsA } = await setupClient.query<{ id: string }>(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, NULL, 'member') RETURNING id;",
        [tenantA, `rls-a-${tenantA}@acme.test`],
      );
      userAId = rowsA[0]!.id;
      const { rows: rowsB } = await setupClient.query<{ id: string }>(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, NULL, 'member') RETURNING id;",
        [tenantB, `rls-b-${tenantB}@acme.test`],
      );
      userBId = rowsB[0]!.id;

      await setupClient.query(
        `INSERT INTO accounts.oidc_identity (tenant_id, user_id, subject) VALUES ($1, $2, 'rls-subject-a'), ($3, $4, 'rls-subject-b');`,
        [tenantA, userAId, tenantB, userBId],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ subject: string }>(
          "SELECT subject FROM accounts.oidc_identity WHERE subject LIKE 'rls-subject-%';",
        );

        expect(rows).toEqual([{ subject: "rls-subject-a" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);

        await expect(
          setupClient.query("SELECT subject FROM accounts.oidc_identity WHERE subject LIKE 'rls-subject-%';"),
        ).rejects.toThrow(/invalid input syntax for type uuid/);
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantB]);

        const { rows } = await setupClient.query<{ subject: string }>(
          "SELECT subject FROM accounts.oidc_identity WHERE subject LIKE 'rls-subject-%';",
        );

        expect(rows).toEqual([{ subject: "rls-subject-b" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
