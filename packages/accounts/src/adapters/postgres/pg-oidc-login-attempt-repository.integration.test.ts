// Integration test for PgOidcLoginAttemptRepository (docs/rules/rule-testing.md
// rule 7; plan-sso-delivery.md Phase 4 "Assumptions" — the short-lived,
// single-use PKCE/state store R8 requires). Real dependency only — connects
// to the actual compose Postgres container, applies accounts/'s OWN real
// migration files verbatim, same convention as
// pg-oidc-identity-repository.integration.test.ts.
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

import { hashOpaqueToken } from "../../domain/hash-token.js";
import type { NewOidcLoginAttempt } from "../../domain/oidc-login-attempt.js";
import { PgOidcLoginAttemptRepository } from "./pg-oidc-login-attempt-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const ROLE = "accounts_oidc_login_attempt_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function newAttemptInput(tenantId: string, state: string, overrides: Partial<NewOidcLoginAttempt> = {}): NewOidcLoginAttempt {
  return {
    tenantId,
    stateHash: hashOpaqueToken(state),
    pkceVerifier: `verifier-${state}`,
    nonce: `nonce-${state}`,
    browserBindingHash: hashOpaqueToken(`binding-${state}`),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

describe("accounts/adapters/postgres — PgOidcLoginAttemptRepository — real Postgres", () => {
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
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Login Attempt Test Tenant A'), ($3, $4, 'Login Attempt Test Tenant B');",
      [tenantA, `oidc-login-attempt-test-tenant-a-${tenantA}`, tenantB, `oidc-login-attempt-test-tenant-b-${tenantB}`],
    );

    // Every accounts/ migration, applied verbatim in filename order.
    for (const filename of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await setupClient.query(readFileSync(path.join(MIGRATIONS_DIR, filename), "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT USAGE ON SCHEMA accounts TO ${ROLE};`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE ON accounts.oidc_login_attempt TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates accounts.oidc_login_attempt with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'oidc_login_attempt' AND relnamespace = 'accounts'::regnamespace;`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });

    it("state_hash is UNIQUE — a second insert with the same hash is rejected by the constraint", async () => {
      const state = `dup-state-${tenantA}`;
      await setupClient.query(
        "INSERT INTO accounts.oidc_login_attempt (tenant_id, state_hash, pkce_verifier, expires_at) VALUES ($1, $2, $3, now() + interval '5 minutes');",
        [tenantA, hashOpaqueToken(state), "verifier-1"],
      );

      await expect(
        setupClient.query(
          "INSERT INTO accounts.oidc_login_attempt (tenant_id, state_hash, pkce_verifier, expires_at) VALUES ($1, $2, $3, now() + interval '5 minutes');",
          [tenantA, hashOpaqueToken(state), "verifier-2"],
        ),
      ).rejects.toThrow(/duplicate key value violates unique constraint/);
    });
  });

  describe("PgOidcLoginAttemptRepository — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const repository = new PgOidcLoginAttemptRepository(pool, pool);

    afterAll(async () => {
      await pool.end();
    });

    it("R8: insert persists the verifier/state pair, and findByStateHash (the bootstrapping, tenant-context-free callback-time lookup) resolves it", async () => {
      const state = `insert-state-${tenantA}`;
      const input = newAttemptInput(tenantA, state);

      const inserted = await repository.insert(input);
      expect(inserted).toMatchObject({
        tenantId: tenantA,
        pkceVerifier: input.pkceVerifier,
        nonce: input.nonce,
        browserBindingHash: input.browserBindingHash.toString("hex"),
        consumedAt: null,
      });

      const resolved = await repository.findByStateHash(input.stateHash);
      expect(resolved).toEqual(inserted);
    });

    it("a row written by the previous image (no nonce or binding) resolves with both null", async () => {
      const stateHash = hashOpaqueToken(`pre-0008-${tenantA}`);
      await setupClient.query(
        "INSERT INTO accounts.oidc_login_attempt (tenant_id, state_hash, pkce_verifier, expires_at) VALUES ($1, $2, 'old', now() + interval '5 minutes');",
        [tenantA, stateHash],
      );

      await expect(repository.findByStateHash(stateHash)).resolves.toMatchObject({ nonce: null, browserBindingHash: null });
    });

    it("findByStateHash returns null for an unrecognized state", async () => {
      const resolved = await repository.findByStateHash(hashOpaqueToken("no-such-state"));
      expect(resolved).toBeNull();
    });

    it("R8: markConsumed sets consumedAt exactly once — a second markConsumed on an already-consumed row is a no-op, never un-consuming it", async () => {
      const state = `consume-state-${tenantA}`;
      const input = newAttemptInput(tenantA, state);
      const inserted = await repository.insert(input);

      expect(await repository.markConsumed(tenantA, inserted.id)).toBe(true);
      const afterFirst = await repository.findByStateHash(input.stateHash);
      expect(afterFirst?.consumedAt).not.toBeNull();
      const consumedAtAfterFirst = afterFirst?.consumedAt;

      expect(await repository.markConsumed(tenantA, inserted.id)).toBe(false);
      const afterSecond = await repository.findByStateHash(input.stateHash);
      expect(afterSecond?.consumedAt).toBe(consumedAtAfterFirst);
    });

    it("insert stamps createdAt with a genuine, parseable ISO-8601 timestamp (not just any truthy value)", async () => {
      const state = `timestamp-state-${tenantA}`;
      const before = Date.now();

      const inserted = await repository.insert(newAttemptInput(tenantA, state));

      const after = Date.now();
      expect(typeof inserted.createdAt).toBe("string");
      const createdAtMs = new Date(inserted.createdAt).getTime();
      expect(Number.isNaN(createdAtMs)).toBe(false);
      expect(createdAtMs).toBeGreaterThanOrEqual(before - 1000);
      expect(createdAtMs).toBeLessThanOrEqual(after + 1000);
    });

    it("deleteExpired: the purge sweep's own delete removes only rows whose expires_at is at or before the given time, returning the deleted count", async () => {
      const expiredState = `expired-state-${tenantA}`;
      const freshState = `fresh-state-${tenantA}`;
      const expiredInput = newAttemptInput(tenantA, expiredState, {
        expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      const freshInput = newAttemptInput(tenantA, freshState);

      await repository.insert(expiredInput);
      const freshAttempt = await repository.insert(freshInput);

      const deletedCount = await repository.deleteExpired(new Date().toISOString());
      expect(deletedCount).toBeGreaterThanOrEqual(1);

      const expiredResolved = await repository.findByStateHash(expiredInput.stateHash);
      expect(expiredResolved).toBeNull();

      const freshResolved = await repository.findByStateHash(freshInput.stateHash);
      expect(freshResolved).toEqual(freshAttempt);
    });

    // insert()'s `if (!row) throw ...` guard is defensive code a plain
    // `INSERT ... VALUES ... RETURNING` can never trigger on its own (see the
    // identical note in pg-oidc-config-repository.integration.test.ts). A
    // real (not mocked — rule-testing.md rule 7) BEFORE INSERT trigger that
    // RETURNs NULL for a sentinel value is what genuinely exercises it.
    describe("insert's defensive no-row guard — real Postgres BEFORE INSERT trigger suppression", () => {
      const sentinelVerifier = "suppress-insert-sentinel-verifier";

      beforeAll(async () => {
        await setupClient.query(`
          CREATE OR REPLACE FUNCTION accounts.suppress_oidc_login_attempt_test_insert() RETURNS TRIGGER AS $$
          BEGIN
            IF NEW.pkce_verifier = '${sentinelVerifier}' THEN
              RETURN NULL;
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await setupClient.query(`
          CREATE TRIGGER suppress_oidc_login_attempt_test_insert_trigger
          BEFORE INSERT ON accounts.oidc_login_attempt
          FOR EACH ROW EXECUTE FUNCTION accounts.suppress_oidc_login_attempt_test_insert();
        `);
      });

      afterAll(async () => {
        await setupClient.query(
          "DROP TRIGGER IF EXISTS suppress_oidc_login_attempt_test_insert_trigger ON accounts.oidc_login_attempt;",
        );
        await setupClient.query("DROP FUNCTION IF EXISTS accounts.suppress_oidc_login_attempt_test_insert();");
      });

      it("insert throws a generic Error when the INSERT...RETURNING genuinely yields no row", async () => {
        const state = `suppressed-insert-state-${tenantA}`;

        await expect(
          repository.insert(newAttemptInput(tenantA, state, { pkceVerifier: sentinelVerifier })),
        ).rejects.toThrow("accounts.oidc_login_attempt insert returned no row");
      });
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO accounts.oidc_login_attempt (tenant_id, state_hash, pkce_verifier, expires_at)
         VALUES ($1, $2, 'rls-verifier-a', now() + interval '5 minutes'),
                ($3, $4, 'rls-verifier-b', now() + interval '5 minutes');`,
        [tenantA, hashOpaqueToken(`rls-state-a-${tenantA}`), tenantB, hashOpaqueToken(`rls-state-b-${tenantB}`)],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ pkce_verifier: string }>(
          "SELECT pkce_verifier FROM accounts.oidc_login_attempt WHERE pkce_verifier LIKE 'rls-verifier-%';",
        );

        expect(rows).toEqual([{ pkce_verifier: "rls-verifier-a" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);

        await expect(
          setupClient.query("SELECT pkce_verifier FROM accounts.oidc_login_attempt WHERE pkce_verifier LIKE 'rls-verifier-%';"),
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

        const { rows } = await setupClient.query<{ pkce_verifier: string }>(
          "SELECT pkce_verifier FROM accounts.oidc_login_attempt WHERE pkce_verifier LIKE 'rls-verifier-%';",
        );

        expect(rows).toEqual([{ pkce_verifier: "rls-verifier-b" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
