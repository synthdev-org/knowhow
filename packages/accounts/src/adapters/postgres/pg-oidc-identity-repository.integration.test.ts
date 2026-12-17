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
import { PgInvitationRepository } from "./pg-invitation-repository.js";
import { PgOidcIdentityRepository } from "./pg-oidc-identity-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const ROLE = "accounts_oidc_identity_rls_test_role";
const ISSUER = "https://idp.example.com";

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
      const { user, identity } = await repository.provisionUser(newUser, ISSUER, "sub-1");

      expect(user).toMatchObject({ tenantId, email: newUser.email, passwordHash: null, role: "member", status: "active" });
      expect(identity).toMatchObject({ tenantId, userId: user.id, issuer: ISSUER, subject: "sub-1" });

      const resolved = await repository.findBySubject(tenantId, ISSUER, "sub-1");
      expect(resolved).toEqual(identity);
    });

    it("findBySubject returns null for an unknown subject", async () => {
      const resolved = await repository.findBySubject(randomUUID(), ISSUER, "no-such-subject");
      expect(resolved).toBeNull();
    });

    it("UNIQUE(tenant_id, issuer, subject): a second provisionUser for the same triple throws typed, not a raw pg error", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Dup Identity Tenant');", [
        tenantId,
        `dup-identity-${tenantId}`,
      ]);
      const email1 = `first-${tenantId}@acme.test`;
      const email2 = `second-${tenantId}@acme.test`;
      await repository.provisionUser({ tenantId, email: email1, passwordHash: null, role: "member" }, ISSUER, "sub-dup");

      await expect(
        repository.provisionUser({ tenantId, email: email2, passwordHash: null, role: "member" }, ISSUER, "sub-dup"),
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
      await repository.provisionUser({ tenantId, email: firstEmail, passwordHash: null, role: "member" }, ISSUER, "sub-atomicity");

      // orphanCandidateEmail is unique, so the accounts.user INSERT inside
      // this call succeeds; the accounts.oidc_identity INSERT that follows
      // it, in the SAME transaction, then fails on UNIQUE(tenant_id,
      // subject) — proving BEGIN/COMMIT/ROLLBACK genuinely rolls back the
      // already-succeeded user insert, not merely that the caller sees a
      // typed error while a partial row silently persists.
      await expect(
        repository.provisionUser(
          { tenantId, email: orphanCandidateEmail, passwordHash: null, role: "member" },
          ISSUER,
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
        ISSUER,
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
        ISSUER,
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
        ISSUER,
        "sub-cascade",
      );

      await setupClient.query("DELETE FROM accounts.user WHERE id = $1;", [user.id]);

      const resolved = await repository.findBySubject(tenantId, ISSUER, "sub-cascade");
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
            ISSUER,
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
            ISSUER,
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

  describe("linkUser and the issuer key (0009)", () => {
    const pool = new Pool(PG_CONNECTION);
    const repository = new PgOidcIdentityRepository(pool, pool);

    afterAll(async () => {
      await pool.end();
    });

    async function seedUser(): Promise<{ tenantId: string; userId: string }> {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Link Tenant');", [tenantId, `link-${tenantId}`]);
      const { rows } = await setupClient.query<{ id: string }>(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, 'h', 'member') RETURNING id;",
        [tenantId, `link-${tenantId}@acme.test`],
      );
      return { tenantId, userId: rows[0]!.id };
    }

    it("links one subject per user per issuer, and resolves by issuer and subject together", async () => {
      const { tenantId, userId } = await seedUser();

      const linked = await repository.linkUser(tenantId, userId, ISSUER, "sub-link");

      await expect(repository.findBySubject(tenantId, ISSUER, "sub-link")).resolves.toEqual(linked);
      await expect(repository.findBySubject(tenantId, "https://other.example.com", "sub-link")).resolves.toBeNull();
      // UNIQUE(tenant_id, user_id, issuer), then UNIQUE(tenant_id, issuer, subject).
      await expect(repository.linkUser(tenantId, userId, ISSUER, "sub-second")).resolves.toBeNull();
      await expect(repository.linkUser(tenantId, userId, ISSUER, "sub-link")).resolves.toBeNull();
      // The same subject from a new issuer is a separate identity.
      await expect(repository.linkUser(tenantId, userId, "https://other.example.com", "sub-link")).resolves.not.toBeNull();
    });

    it("refuses a subject already linked to another user of the tenant", async () => {
      const { tenantId, userId } = await seedUser();
      const { rows } = await setupClient.query<{ id: string }>(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, 'h', 'member') RETURNING id;",
        [tenantId, `second-${tenantId}@acme.test`],
      );
      await repository.linkUser(tenantId, userId, ISSUER, "sub-shared");

      await expect(repository.linkUser(tenantId, rows[0]!.id, ISSUER, "sub-shared")).resolves.toBeNull();
    });
  });

  describe("provisionUser and a pending invitation", () => {
    const pool = new Pool(PG_CONNECTION);
    const repository = new PgOidcIdentityRepository(pool, pool);
    const invitations = new PgInvitationRepository(pool, pool);

    afterAll(async () => {
      await pool.end();
    });

    async function seedTenant(): Promise<{ tenantId: string; inviterId: string }> {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Invite Tenant');", [tenantId, `invite-${tenantId}`]);
      const { rows } = await setupClient.query<{ id: string }>(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, 'h', 'admin') RETURNING id;",
        [tenantId, `inviter-${tenantId}@acme.test`],
      );
      return { tenantId, inviterId: rows[0]!.id };
    }

    async function invite(
      seed: { tenantId: string; inviterId: string },
      email: string,
      options: { status?: string; expiresIn?: string } = {},
    ): Promise<string> {
      const { rows } = await setupClient.query<{ id: string }>(
        `INSERT INTO accounts.invitation (tenant_id, email, role, invited_by_user_id, token_hash, status, expires_at)
         VALUES ($1, $2, 'admin', $3, decode(md5(random()::text), 'hex'), $4, now() + $5::interval) RETURNING id;`,
        [seed.tenantId, email, seed.inviterId, options.status ?? "pending", options.expiresIn ?? "1 day"],
      );
      return rows[0]!.id;
    }

    const statusOf = async (id: string) =>
      (await setupClient.query<{ status: string }>("SELECT status FROM accounts.invitation WHERE id = $1;", [id])).rows[0]?.status;

    const provision = (tenantId: string, email: string, subject: string) =>
      repository.provisionUser({ tenantId, email, passwordHash: null, role: "member" }, ISSUER, subject);

    it("gives the invited role and accepts the invitation, matching the email case-insensitively", async () => {
      const seed = await seedTenant();
      const id = await invite(seed, `New.Hire-${seed.tenantId}@Acme.test`);

      const { user } = await provision(seed.tenantId, `new.hire-${seed.tenantId}@acme.test`, "sub-invited");

      expect(user.role).toBe("admin");
      await expect(statusOf(id)).resolves.toBe("accepted");
    });

    it.each([
      ["revoked", { status: "revoked" }],
      ["already accepted", { status: "accepted" }],
      ["expired", { expiresIn: "-1 minute" }],
    ])("ignores a %s invitation", async (_name, options) => {
      const seed = await seedTenant();
      const email = `ignored-${seed.tenantId}@acme.test`;
      const id = await invite(seed, email, options);
      const before = await statusOf(id);

      const { user } = await provision(seed.tenantId, email, "sub-ignored");

      expect(user.role).toBe("member");
      await expect(statusOf(id)).resolves.toBe(before);
    });

    it("ignores another tenant's invitation", async () => {
      const [inviting, signingIn] = [await seedTenant(), await seedTenant()];
      const email = `elsewhere-${inviting.tenantId}@acme.test`;
      const id = await invite(inviting, email);

      const { user } = await provision(signingIn.tenantId, email, "sub-elsewhere");

      expect(user.role).toBe("member");
      await expect(statusOf(id)).resolves.toBe("pending");
    });

    it("leaves the invitation pending when provisioning rolls back", async () => {
      const seed = await seedTenant();
      const email = `rollback-${seed.tenantId}@acme.test`;
      await provision(seed.tenantId, `first-${seed.tenantId}@acme.test`, "sub-taken");
      const id = await invite(seed, email);

      await expect(provision(seed.tenantId, email, "sub-taken")).rejects.toBeInstanceOf(EmailAlreadyInUseError);

      await expect(statusOf(id)).resolves.toBe("pending");
    });

    it("waits for a revoke in flight and then does not grant the revoked role", async () => {
      const seed = await seedTenant();
      const email = `race-${seed.tenantId}@acme.test`;
      const id = await invite(seed, email);
      await setupClient.query("BEGIN");
      await setupClient.query("UPDATE accounts.invitation SET status = 'revoked' WHERE id = $1;", [id]);

      const provisioning = provision(seed.tenantId, email, "sub-race");
      await expect
        .poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%accounts.invitation%';")).rows.length)
        .toBeGreaterThan(0);
      await setupClient.query("COMMIT");

      expect((await provisioning).user.role).toBe("member");
      await expect(statusOf(id)).resolves.toBe("revoked");
    });

    it("a revoke that lost the race does not overwrite the accepted status", async () => {
      const seed = await seedTenant();
      const email = `late-revoke-${seed.tenantId}@acme.test`;
      const id = await invite(seed, email);
      await provision(seed.tenantId, email, "sub-late");

      await invitations.updateStatus(seed.tenantId, id, "revoked");

      await expect(statusOf(id)).resolves.toBe("accepted");
    });
  });

  describe("migration 0009 over existing identities", () => {
    // A non-superuser, non-BYPASSRLS owner: a superuser would skip RLS and
    // hide a backfill that cannot run without NO FORCE.
    const OWNER = "accounts_oidc_identity_owner_test_role";
    const RESOLVER = "accounts.resolve_oidc_identity_by_subject(uuid, text, text)";

    afterAll(async () => {
      await setupClient.query("RESET ROLE;");
      await setupClient.query("ALTER TABLE accounts.oidc_identity OWNER TO CURRENT_USER;");
      await setupClient.query("ALTER TABLE accounts.oidc_config OWNER TO CURRENT_USER;");
      await setupClient.query(`ALTER FUNCTION ${RESOLVER} OWNER TO CURRENT_USER;`);
      await setupClient.query(`DROP OWNED BY ${OWNER};`);
      await setupClient.query(`DROP ROLE ${OWNER};`);
    });

    it("backfills each identity with its tenant's configured issuer, verbatim, and leaves RLS forced", async () => {
      // Back to the 0008 shape.
      await setupClient.query("DELETE FROM accounts.oidc_identity;");
      await setupClient.query("ALTER TABLE accounts.oidc_identity DROP COLUMN issuer CASCADE;");
      await setupClient.query("ALTER TABLE accounts.oidc_identity ADD CONSTRAINT oidc_identity_tenant_id_subject_key UNIQUE (tenant_id, subject);");
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Backfill');", [tenantId, `backfill-${tenantId}`]);
      await setupClient.query(
        `INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
         VALUES ($1, 'https://idp.example.com/', 'client', '\\x00', 'backfill.example.com');`,
        [tenantId],
      );
      const { rows: users } = await setupClient.query<{ id: string }>(
        "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, NULL, 'member') RETURNING id;",
        [tenantId, `backfill-${tenantId}@acme.test`],
      );
      await setupClient.query("INSERT INTO accounts.oidc_identity (tenant_id, user_id, subject) VALUES ($1, $2, 'sub-old');", [
        tenantId,
        users[0]!.id,
      ]);
      await setupClient.query(`CREATE ROLE ${OWNER} NOLOGIN;`);
      await setupClient.query(`GRANT USAGE, CREATE ON SCHEMA accounts TO ${OWNER};`);
      await setupClient.query(`ALTER TABLE accounts.oidc_identity OWNER TO ${OWNER};`);
      await setupClient.query(`ALTER TABLE accounts.oidc_config OWNER TO ${OWNER};`);
      await setupClient.query(`ALTER FUNCTION ${RESOLVER} OWNER TO ${OWNER};`);

      await setupClient.query(`SET ROLE ${OWNER};`);
      await setupClient.query(readFileSync(path.join(MIGRATIONS_DIR, "0009_accounts_oidc_identity_issuer.sql"), "utf-8"));
      await setupClient.query("RESET ROLE;");

      const { rows } = await setupClient.query<{ issuer: string }>(
        "SELECT issuer FROM accounts.oidc_identity WHERE tenant_id = $1;",
        [tenantId],
      );
      expect(rows).toEqual([{ issuer: "https://idp.example.com/" }]);
      const { rows: rls } = await setupClient.query<{ relforcerowsecurity: boolean }>(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid IN ('accounts.oidc_identity'::regclass, 'accounts.oidc_config'::regclass);",
      );
      expect(rls).toEqual([{ relforcerowsecurity: true }, { relforcerowsecurity: true }]);
    });
  });
});
