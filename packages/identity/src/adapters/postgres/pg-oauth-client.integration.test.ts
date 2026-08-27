// Integration test for the oauth_client adapter trio (docs/rules/rule-
// testing.md rule 7; docs/plans/plan-oidc-machine-credentials.md Phase 1
// "Tests"). Real Postgres only — applies identity/'s own real migration
// files verbatim (0001-0004, filename-sorted, mirrors identity-resolution.
// integration.test.ts's own discipline) against the compose/CI Postgres
// instance. A separate file from identity-resolution.integration.test.ts
// (rather than appended to it) to keep each per-adapter suite focused —
// same "one per adapter, real DB" rule-testing rule 7 shape, just split
// across files for this new table rather than growing an already-large
// existing suite.
//
// Proves:
//   (a) identity.resolve_oauth_client's SECURITY DEFINER resolution path
//       works with app.tenant_id UNSET (the bootstrapping property), and
//       the resolution role has no direct SELECT on the base table;
//   (b) UNIQUE(issuer, client_id) is enforced at the DB level;
//   (c) PgOAuthClientLister.list is tenant-scoped against a REAL two-tenant
//       seeded database (not merely the fake-store assertion in the unit
//       tier);
//   (d) PgOAuthClientRevoker.revoke is idempotent via the REAL adapter,
//       twice, against real Postgres.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgOAuthClientLister } from "./pg-oauth-client-lister.js";
import { PgOAuthClientRevoker } from "./pg-oauth-client-revoker.js";
import { PgOAuthClientStore } from "./pg-oauth-client-store.js";
import type { PgPool } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATHS = [
  path.join(CURRENT_DIR, "migrations/0001_identity_schema.sql"),
  path.join(CURRENT_DIR, "migrations/0002_api_key_tenant_id_index.sql"),
  path.join(CURRENT_DIR, "migrations/0003_webhook_token.sql"),
  path.join(CURRENT_DIR, "migrations/0004_oauth_client.sql"),
];
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const RESOLUTION_ROLE = "identity_oauth_resolution_test_role";

describe("identity/adapters/postgres — oauth_client, real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    await client.connect();

    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");

    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'OAuth Test Tenant A'), ($3, $4, 'OAuth Test Tenant B');",
      [tenantA, `oauth-test-tenant-a-${tenantA}`, tenantB, `oauth-test-tenant-b-${tenantB}`],
    );

    for (const migrationPath of MIGRATION_PATHS) {
      await client.query(readFileSync(migrationPath, "utf-8"));
    }

    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`CREATE ROLE ${RESOLUTION_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA identity TO ${RESOLUTION_ROLE};`);
    await client.query(`GRANT EXECUTE ON FUNCTION identity.resolve_oauth_client(TEXT, TEXT) TO ${RESOLUTION_ROLE};`);
    // Deliberately NO SELECT grant — the resolution role must be unable to
    // enumerate the store, only resolve an exact (issuer, client_id) match.
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await client.end();
  });

  describe("resolution path — works with app.tenant_id unset, no enumeration", () => {
    it("resolves an oauth_client registration through the SECURITY DEFINER function with no tenant context set", async () => {
      const issuer = `https://idp-${randomUUID()}.example.com`;
      await client.query(
        `INSERT INTO identity.oauth_client (tenant_id, issuer, client_id, access_level) VALUES ($1, $2, 'client-a', 'internal');`,
        [tenantA, issuer],
      );

      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
        const { rows } = await client.query<{ tenant_id: string; access_level: string; status: string }>(
          "SELECT tenant_id, access_level, status FROM identity.resolve_oauth_client($1, $2);",
          [issuer, "client-a"],
        );
        expect(rows).toEqual([{ tenant_id: tenantA, access_level: "internal", status: "active" }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns no row for an unregistered (issuer, client_id) pair", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
        const { rows } = await client.query(
          "SELECT * FROM identity.resolve_oauth_client($1, $2);",
          ["https://never-registered.example.com", "never-registered-client"],
        );
        expect(rows).toEqual([]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("denies the resolution role direct SELECT on the base table", async () => {
      await client.query("BEGIN");
      try {
        const { rows } = await client.query<{ has_privilege: boolean }>(
          "SELECT has_table_privilege($1, 'identity.oauth_client', 'SELECT') AS has_privilege;",
          [RESOLUTION_ROLE],
        );
        expect(rows[0]?.has_privilege).toBe(false);

        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        await expect(client.query("SELECT * FROM identity.oauth_client;")).rejects.toThrow(/permission denied/);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  it("enforces UNIQUE(issuer, client_id) at the DB level", async () => {
    const issuer = `https://idp-unique-${randomUUID()}.example.com`;
    await client.query(
      `INSERT INTO identity.oauth_client (tenant_id, issuer, client_id, access_level) VALUES ($1, $2, 'dup-client', 'internal');`,
      [tenantA, issuer],
    );

    await expect(
      client.query(
        `INSERT INTO identity.oauth_client (tenant_id, issuer, client_id, access_level) VALUES ($1, $2, 'dup-client', 'internal');`,
        [tenantB, issuer],
      ),
    ).rejects.toThrow(/duplicate key value violates unique constraint/);
  });

  describe("management adapters — PgOAuthClientStore.insert/PgOAuthClientLister/PgOAuthClientRevoker over a real pool", () => {
    const tenantC = randomUUID();
    const tenantD = randomUUID();

    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    const identityPool = pool as unknown as PgPool;

    const store = new PgOAuthClientStore(identityPool);
    const lister = new PgOAuthClientLister(identityPool);
    const revoker = new PgOAuthClientRevoker(identityPool);

    let recordIdC: string;

    beforeAll(async () => {
      await client.query(
        "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'OAuth Test Tenant C'), ($3, $4, 'OAuth Test Tenant D');",
        [tenantC, `oauth-test-tenant-c-${tenantC}`, tenantD, `oauth-test-tenant-d-${tenantD}`],
      );

      const resultC = await store.insert({
        tenantId: tenantC,
        issuer: `https://idp-c-${randomUUID()}.example.com`,
        clientId: "client-c",
        accessLevel: "internal",
        proofToken: "unused-at-this-layer",
      });
      if (!resultC.ok) {
        throw new Error(`fixture insert for tenant C failed: ${resultC.reason}`);
      }
      recordIdC = resultC.record.id;

      const resultD = await store.insert({
        tenantId: tenantD,
        issuer: `https://idp-d-${randomUUID()}.example.com`,
        clientId: "client-d",
        accessLevel: "public",
        proofToken: "unused-at-this-layer",
      });
      if (!resultD.ok) {
        throw new Error(`fixture insert for tenant D failed: ${resultD.reason}`);
      }
    });

    afterAll(async () => {
      await pool.end();
      await client.query("DELETE FROM identity.oauth_client WHERE tenant_id IN ($1, $2);", [tenantC, tenantD]);
      await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantC, tenantD]);
    });

    it("insert() maps a real UNIQUE(issuer, client_id) violation to a typed conflict, not a raw throw", async () => {
      const issuer = `https://idp-conflict-${randomUUID()}.example.com`;
      const first = await store.insert({ tenantId: tenantC, issuer, clientId: "conflict-client", accessLevel: "internal", proofToken: "x" });
      expect(first.ok).toBe(true);

      const second = await store.insert({ tenantId: tenantD, issuer, clientId: "conflict-client", accessLevel: "public", proofToken: "x" });
      expect(second).toEqual({ ok: false, reason: "conflict" });
    });

    it("findByIssuerAndClientId resolves a registered client through the real adapter method itself, against real Postgres (plan-audit gap — previously only the raw SQL function was integration-tested, not this class method)", async () => {
      const issuer = `https://idp-find-${randomUUID()}.example.com`;
      const inserted = await store.insert({
        tenantId: tenantC,
        issuer,
        clientId: "client-find-me",
        accessLevel: "restricted",
        proofToken: "unused-at-this-layer",
      });
      if (!inserted.ok) {
        throw new Error(`fixture insert for findByIssuerAndClientId test failed: ${inserted.reason}`);
      }

      const found = await store.findByIssuerAndClientId(issuer, "client-find-me");

      expect(found).toEqual({
        id: inserted.record.id,
        tenantId: tenantC,
        issuer,
        clientId: "client-find-me",
        accessLevel: "restricted",
        status: "active",
        createdAt: inserted.record.createdAt,
        updatedAt: inserted.record.updatedAt,
      });
    });

    it("findByIssuerAndClientId returns null for an unregistered (issuer, client_id) pair, via the real adapter method", async () => {
      const found = await store.findByIssuerAndClientId(`https://idp-never-registered-${randomUUID()}.example.com`, "never-registered-client");

      expect(found).toBeNull();
    });

    it("lists only the requesting tenant's registrations, never another tenant's — real two-tenant seeded database", async () => {
      const summariesC = await lister.list({ tenantId: tenantC });
      expect(summariesC.map((r) => r.id)).toContain(recordIdC);
      expect(summariesC.every((r) => r.tenantId === tenantC)).toBe(true);

      const summariesD = await lister.list({ tenantId: tenantD });
      expect(summariesD.every((r) => r.tenantId === tenantD)).toBe(true);
      expect(summariesD.map((r) => r.id)).not.toContain(recordIdC);
    });

    it("revoke is idempotent via the real adapter — repeat and unknown-id revokes are silent successes", async () => {
      await revoker.revoke({ tenantId: tenantC, id: recordIdC });

      const afterFirst = await lister.list({ tenantId: tenantC });
      expect(afterFirst.find((r) => r.id === recordIdC)?.status).toBe("revoked");

      await expect(revoker.revoke({ tenantId: tenantC, id: recordIdC })).resolves.toBeUndefined();
      await expect(revoker.revoke({ tenantId: tenantC, id: randomUUID() })).resolves.toBeUndefined();

      const afterAllRevokes = await lister.list({ tenantId: tenantC });
      expect(afterAllRevokes.find((r) => r.id === recordIdC)?.status).toBe("revoked");
    });

    it("recordVerificationFailure updates the operational-visibility columns, verified both via a raw query and via the real PgOAuthClientLister", async () => {
      await store.recordVerificationFailure(recordIdC, tenantC, "signature invalid");

      const { rows } = await client.query<{ last_verification_error: string; last_verification_error_at: Date | null }>(
        "SELECT last_verification_error, last_verification_error_at FROM identity.oauth_client WHERE id = $1;",
        [recordIdC],
      );
      expect(rows[0]?.last_verification_error).toBe("signature invalid");
      expect(rows[0]?.last_verification_error_at).not.toBeNull();

      // OAuthClientRecord's own doc comment: PgOAuthClientLister.list() is
      // the ONE read path that surfaces these two columns (accounts/'s
      // Phase 3 ListAccountOAuthClients wrapper depends on this) — confirmed
      // here against the real adapter, not just the raw column read above.
      const listed = await lister.list({ tenantId: tenantC });
      const row = listed.find((r) => r.id === recordIdC);
      expect(row?.lastVerificationError).toBe("signature invalid");
      expect(row?.lastVerificationErrorAt).not.toBeNull();
    });
  });
});
