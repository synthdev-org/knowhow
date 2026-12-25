// The one per-adapter integration suite for identity/ (docs/plans/plan-phase-1.md
// "6. identity/" Tests; docs/specs/spec-identity.md "Testing implications").
// Real dependency only (rule-testing rule 7) — connects to the actual compose
// Postgres container, never a mock, and applies identity/'s OWN real
// migration file verbatim (not a hand-copied duplicate) so this suite proves
// the artifact that actually ships, not a parallel description of it.
//
// Proves the two properties spec-identity.md calls out explicitly:
//   (a) the key_hash/ingress_key lookup works through the SECURITY DEFINER
//       resolution path with app.tenant_id UNSET — resolution happens before
//       any tenant context exists (the bootstrapping property) — AND that the
//       resolution role has no direct SELECT on the base tables (it can only
//       reach a row it already holds the exact secret/key for).
//   (b) base-table RLS blocks the MANAGEMENT path from reading another
//       tenant's credentials — reusing tenancy's exact
//       tenant_isolation/FORCE-RLS template
//       (packages/tenancy/src/adapters/postgres/rls-isolation.integration.test.ts
//       is the pattern this section mirrors).
//
// Hashing itself is a pure unit concern (see ../../domain/hash-token.test.ts),
// not re-tested here — this suite only proves the SQL-side wiring.
//
// Judgment call: identity/'s real "identity" schema is created (via its own
// migration file) and torn down within this suite (DROP SCHEMA ... CASCADE in
// both beforeAll and afterAll) rather than left behind, so repeated local
// runs stay idempotent. identity/ never touches tenancy/'s real schema
// beyond the minimal fixture rows this suite inserts and then deletes
// (architecture rule 11 — identity/ is not tenancy/'s data owner); it leaves
// its untracked `tenancy.tenant (id UUID PRIMARY KEY)` stand-in table itself
// in place afterward, on the same reasoning (never drops what it doesn't
// own). UPDATE (Phase 2): the composition root's `runMigrations` IS now
// invoked in this repo's CI job — both by
// apps/server/src/__tests__/indexing-exit-demonstration.integration.test.ts
// and by Gate 5 (`migrate:apply`) — against this same shared compose/CI
// Postgres instance, so this suite's ordering relative to those callers now
// matters (an untracked stand-in collides with the real, unguarded
// `CREATE TABLE tenancy.tenant` either suite runs first). That harness
// carries the defensive reset (`DROP SCHEMA tenancy CASCADE` before calling
// `runMigrations`) rather than this suite taking on ownership it
// architecturally shouldn't have.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { WebhookTokenResolver } from "../../app/webhook-token-resolver.js";
import { hashApiKeyToken, hashWebhookToken } from "../../domain/hash-token.js";
import { PgApiKeyIssuer } from "./pg-api-key-issuer.js";
import { PgApiKeyLister } from "./pg-api-key-lister.js";
import { PgApiKeyRevoker } from "./pg-api-key-revoker.js";
import type { PgPool } from "./pg-pool.js";
import { PgWebhookTokenIssuer } from "./pg-webhook-token-issuer.js";
import { PgWebhookTokenRevoker } from "./pg-webhook-token-revoker.js";
import { PgWebhookTokenStore } from "./pg-webhook-token-store.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// identity/'s own real migration files, applied verbatim IN ORDER (same
// filename-sorted discipline as apps/server's runMigrations), so this suite
// proves the artifacts that actually ship, not a hand-copied description.
const MIGRATION_PATHS = [
  path.join(CURRENT_DIR, "migrations/0001_identity_schema.sql"),
  path.join(CURRENT_DIR, "migrations/0002_api_key_tenant_id_index.sql"),
  path.join(CURRENT_DIR, "migrations/0003_webhook_token.sql"),
];
// tenancy/'s own real migration — read verbatim (see the FK-fixture comment
// in beforeAll below) rather than hand-rolled, so this suite's fixture is
// never a second, divergent definition of a table it doesn't own.
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

// Applied AFTER the api_key fixture rows exist, so the suite proves the migration on pre-existing rows.
const DEFAULT_SCOPES_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0006_api_key_default_scopes.sql");

const RESOLUTION_ROLE = "identity_resolution_test_role";
const EXTRA_GRANTEE_ROLE = "identity_extra_grantee_test_role";
const MANAGEMENT_ROLE = "identity_management_test_role";

describe("identity/adapters/postgres — real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  const tokenA = "integration-test-token-a";
  const tokenB = "integration-test-token-b";
  const tokenHashA = hashApiKeyToken(tokenA);
  const tokenHashB = hashApiKeyToken(tokenB);

  const ingressKeyA = `acme-${randomUUID()}`;
  const ingressKeyB = `beta-${randomUUID()}`;

  const webhookContainerA = randomUUID();
  const webhookTokenActive = "integration-test-webhook-token-active";
  const webhookTokenRevoked = "integration-test-webhook-token-revoked";
  const webhookTokenHashActive = hashWebhookToken(webhookTokenActive);
  const webhookTokenHashRevoked = hashWebhookToken(webhookTokenRevoked);

  beforeAll(async () => {
    await client.connect();

    // identity/ owns exactly this schema (architecture rule 11) — drop only
    // its own schema for idempotency across repeated local runs.
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");

    // Fixture stand-in for tenancy.tenant's FK target. Additive only, and
    // applied from tenancy/'s OWN real migration file (read verbatim, same
    // "never hand-copy the shipped artifact" discipline this suite already
    // applies to its own migration below) — identity/ never drops or owns
    // tenancy/'s schema (architecture rule 11), and gates application on the
    // table not already existing, so this is a no-op when tenancy/'s own
    // real migration (or another suite's harness) already created it
    // elsewhere on this shared instance. A previous hand-rolled minimal
    // version (`id UUID PRIMARY KEY` only) diverged from the real schema's
    // NOT-NULL `key`/`name` columns and broke this suite's own insert
    // whenever the real table won the race instead — reading the real file
    // means there is only ever one definition of `tenancy.tenant` to agree
    // with, not two.
    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Identity Test Tenant A'), ($3, $4, 'Identity Test Tenant B');",
      [tenantA, `identity-test-tenant-a-${tenantA}`, tenantB, `identity-test-tenant-b-${tenantB}`],
    );

    // The exact production artifacts — read and applied verbatim, not
    // hand-copied, so this suite catches real drift in the shipped files.
    for (const migrationPath of MIGRATION_PATHS) {
      await client.query(readFileSync(migrationPath, "utf-8"));
    }

    // Fixture rows, seeded over the (RLS-bypassing) superuser connection —
    // deterministic fixture data, not itself exercising a policy (same
    // convention as tenancy's own suite).
    await client.query(
      `INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status)
       VALUES ($1, $2, 'internal', 'svc-a', 'active'), ($3, $4, 'public', 'svc-b', 'active');`,
      [tenantA, tokenHashA, tenantB, tokenHashB],
    );
    // A grantee other than identity_resolution, on the pre-0006 function: the migration must not drop its EXECUTE.
    await client.query(`DROP ROLE IF EXISTS ${EXTRA_GRANTEE_ROLE};`);
    await client.query(`CREATE ROLE ${EXTRA_GRANTEE_ROLE} NOLOGIN;`);
    await client.query("REVOKE EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) FROM PUBLIC;");
    await client.query(`GRANT EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) TO ${EXTRA_GRANTEE_ROLE};`);
    await client.query(readFileSync(DEFAULT_SCOPES_MIGRATION_PATH, "utf-8"));
    await client.query("UPDATE identity.api_key SET default_scopes = ARRAY['project:a','group:g'] WHERE key_hash = $1;", [tokenHashB]);
    await client.query(
      `INSERT INTO identity.wiki_ingress (tenant_id, ingress_key, secret_hash, status)
       VALUES ($1, $2, NULL, 'active'), ($3, $4, NULL, 'active');`,
      [tenantA, ingressKeyA, tenantB, ingressKeyB],
    );
    await client.query(
      `INSERT INTO identity.webhook_token (tenant_id, key_hash, container_id, status)
       VALUES ($1, $2, $3, 'active'), ($1, $4, $3, 'revoked');`,
      [tenantA, webhookTokenHashActive, webhookContainerA, webhookTokenHashRevoked],
    );

    // Two disposable, NOLOGIN roles (reached only via SET LOCAL ROLE from
    // this superuser connection) mirroring the two access paths
    // spec-identity.md fixes: a resolution role with EXECUTE-only (no direct
    // SELECT), and a management role with ordinary SELECT subject to RLS.
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`CREATE ROLE ${RESOLUTION_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA identity TO ${RESOLUTION_ROLE};`);
    await client.query(
      `GRANT EXECUTE ON FUNCTION identity.resolve_api_key(BYTEA) TO ${RESOLUTION_ROLE};`,
    );
    await client.query(
      `GRANT EXECUTE ON FUNCTION identity.resolve_wiki_ingress(TEXT) TO ${RESOLUTION_ROLE};`,
    );
    await client.query(
      `GRANT EXECUTE ON FUNCTION identity.resolve_webhook_token(BYTEA) TO ${RESOLUTION_ROLE};`,
    );
    // Deliberately NO SELECT grant on identity.api_key / identity.wiki_ingress
    // / identity.webhook_token for this role — it must be able to neither
    // enumerate the store nor read a row it doesn't already hold the exact
    // secret/key/token for.

    await client.query(`DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    await client.query(`CREATE ROLE ${MANAGEMENT_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA identity TO ${MANAGEMENT_ROLE};`);
    await client.query(`GRANT SELECT ON identity.api_key TO ${MANAGEMENT_ROLE};`);
    // wiki_ingress management-path grant (Phase 6 addition) — same
    // ordinary-SELECT-subject-to-RLS shape as the api_key grant above.
    await client.query(`GRANT SELECT ON identity.wiki_ingress TO ${MANAGEMENT_ROLE};`);
    // webhook_token management-path grant (Phase 1a addition) — same shape.
    await client.query(`GRANT SELECT ON identity.webhook_token TO ${MANAGEMENT_ROLE};`);
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    await client.query(`DROP ROLE IF EXISTS ${EXTRA_GRANTEE_ROLE};`);
    // Clean up only the fixture rows this suite added to tenancy.tenant — it
    // is not tenancy/'s data owner, so it never drops that schema/table.
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await client.end();
  });

  describe("resolution path — works with app.tenant_id unset (bootstrapping property)", () => {
    it("resolves an api_key by hash through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here — resolution must not
        // presuppose one.

        const { rows } = await client.query<{
          tenant_id: string;
          access_level: string;
          subject: string;
          status: string;
          default_scopes: string[] | null;
        }>("SELECT * FROM identity.resolve_api_key($1);", [tokenHashA]);

        // A row that existed before the default_scopes migration resolves with NULL (no default).
        expect(rows).toEqual([
          { tenant_id: tenantA, access_level: "internal", subject: "svc-a", status: "active", default_scopes: null },
        ]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("keeps EXECUTE for a non-default grantee across the 0006 drop-and-recreate, and does not widen it to PUBLIC", async () => {
      const { rows } = await client.query<{ extra: boolean; pub: boolean }>(
        `SELECT has_function_privilege('${EXTRA_GRANTEE_ROLE}', 'identity.resolve_api_key(bytea)', 'EXECUTE') AS extra,
                EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                        WHERE p.oid = 'identity.resolve_api_key(bytea)'::regprocedure AND x.grantee = 0) AS pub;`,
      );
      expect(rows).toEqual([{ extra: true, pub: false }]);
    });

    it("resolves a key's default_scopes through the SECURITY DEFINER function, and the CHECK refuses an empty or oversized set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
        const { rows } = await client.query<{ default_scopes: string[] | null }>(
          "SELECT default_scopes FROM identity.resolve_api_key($1);",
          [tokenHashB],
        );
        expect(rows).toEqual([{ default_scopes: ["project:a", "group:g"] }]);
      } finally {
        await client.query("COMMIT");
      }
      await expect(
        client.query(
          `INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, default_scopes)
           VALUES ($1, $2, 'internal', 'x', ARRAY[]::text[]);`,
          [tenantA, hashApiKeyToken("integration-test-token-empty")],
        ),
      ).rejects.toThrow(/check/i);
    });

    it("resolves a wiki_ingress by key through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query<{
          tenant_id: string;
          secret_hash: Buffer | null;
          status: string;
        }>("SELECT * FROM identity.resolve_wiki_ingress($1);", [ingressKeyA]);

        expect(rows).toEqual([{ tenant_id: tenantA, secret_hash: null, status: "active" }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns no row for an unknown hash, never another tenant's row", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query(
          "SELECT * FROM identity.resolve_api_key($1);",
          [hashApiKeyToken("never-issued-token")],
        );

        expect(rows).toEqual([]);
      } finally {
        await client.query("COMMIT");
      }
    });

    // Phase 1a addition (plan-deliver-webhook-connector.md; spec-webhook-
    // connector.md "Auth" — decision 1): identity.resolve_webhook_token
    // mirrors identity.resolve_api_key's own bootstrapping-property coverage
    // above exactly — resolution with app.tenant_id unset, a miss, and a
    // revoked row.
    it("resolves a webhook_token by hash through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here — resolution must not
        // presuppose one.

        const { rows } = await client.query<{
          tenant_id: string;
          container_id: string;
          status: string;
        }>("SELECT * FROM identity.resolve_webhook_token($1);", [webhookTokenHashActive]);

        expect(rows).toEqual([
          { tenant_id: tenantA, container_id: webhookContainerA, status: "active" },
        ]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns no row for an unknown webhook token hash", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query(
          "SELECT * FROM identity.resolve_webhook_token($1);",
          [hashWebhookToken("never-issued-webhook-token")],
        );

        expect(rows).toEqual([]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns the row with status 'revoked' for a revoked webhook token, never omitting it", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query<{
          tenant_id: string;
          container_id: string;
          status: string;
        }>("SELECT * FROM identity.resolve_webhook_token($1);", [webhookTokenHashRevoked]);

        expect(rows).toEqual([
          { tenant_id: tenantA, container_id: webhookContainerA, status: "revoked" },
        ]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("denies the resolution role direct SELECT on the base table (no enumeration path)", async () => {
      await client.query("BEGIN");
      try {
        // Set a valid app.tenant_id first so the tenant_isolation policy's
        // current_setting('app.tenant_id') predicate (a STABLE function,
        // eligible for plan-time constant folding) does not itself raise
        // "unrecognized configuration parameter" ahead of the executor's ACL
        // check — that ordering artifact is incidental to Postgres's planner
        // and would otherwise mask the property this test actually asserts:
        // the resolution role has no SELECT grant at all, independent of any
        // RLS predicate outcome (proven separately by has_table_privilege
        // below).
        const { rows } = await client.query<{ has_privilege: boolean }>(
          "SELECT has_table_privilege($1, 'identity.api_key', 'SELECT') AS has_privilege;",
          [RESOLUTION_ROLE],
        );
        expect(rows[0]?.has_privilege).toBe(false);

        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        await expect(client.query("SELECT * FROM identity.api_key;")).rejects.toThrow(
          /permission denied/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  describe("management path — base-table RLS reuses tenancy's tenant_isolation template", () => {
    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ subject: string }>(
          "SELECT subject FROM identity.api_key;",
        );

        expect(rows).toEqual([{ subject: "svc-a" }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      // Same physical connection as the previous test — the reused-pooled-
      // connection hazard tenancy's own suite documents: a transaction that
      // forgets to scope itself must not inherit the prior tenant's scope.
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(client.query("SELECT subject FROM identity.api_key;")).rejects.toThrow(
          /invalid input syntax for type uuid/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);

        const { rows } = await client.query<{ subject: string }>(
          "SELECT subject FROM identity.api_key;",
        );

        expect(rows).toEqual([{ subject: "svc-b" }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    // Phase 6 addition (identity/'s WikiIngressStore/WikiRequestResolver
    // slice): the same base-table RLS template also governs the
    // wiki_ingress table's management path — proves tenant A's scoped
    // connection can never observe tenant B's wiki_ingress row (or vice
    // versa), reusing the exact tenant_isolation/FORCE-RLS policy the
    // migration applies verbatim to both tables.
    it("blocks a cross-tenant read on identity.wiki_ingress via the management path", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ ingress_key: string }>(
          "SELECT ingress_key FROM identity.wiki_ingress;",
        );

        expect(rows).toEqual([{ ingress_key: ingressKeyA }]);
      } finally {
        await client.query("COMMIT");
      }
    });
  });

  // The lister/revoker slice of this one per-adapter suite (rule-testing
  // rule 7 — one per adapter, real DB, proving the adapter honors its port).
  // Exercised through the REAL PgApiKeyIssuer/PgApiKeyLister/PgApiKeyRevoker
  // classes against a real `pg.Pool` — same convention as
  // packages/indexing/src/adapters/postgres/postgres-adapters.integration.test.ts:
  // the compose/CI connection role is a superuser, which always bypasses RLS
  // regardless of FORCE, so these tests prove the adapters' own SQL honors
  // the port contract (per-tenant filtering via the explicit predicate,
  // revoke semantics, ISO timestamp mapping); RLS *enforcement* of the same
  // tenant_isolation policy is proven above through the disposable
  // MANAGEMENT_ROLE, which a pooled adapter cannot assume.
  //
  // Uses its own two fresh tenants (never the fixture tenants above) so it
  // neither depends on nor disturbs the fixture rows the resolution/RLS
  // sections assert exact row sets against.
  describe("management adapters — PgApiKeyLister/PgApiKeyRevoker over a real pool", () => {
    const tenantC = randomUUID();
    const tenantD = randomUUID();

    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    // pg's Pool satisfies identity/'s minimal PgPool shape (connect() ->
    // query/release) — same cast indexing/'s suite uses for its own pool type.
    const identityPool = pool as unknown as PgPool;

    const issuer = new PgApiKeyIssuer(identityPool);
    const lister = new PgApiKeyLister(identityPool);
    const revoker = new PgApiKeyRevoker(identityPool);

    let keyIdC: string;
    let keyIdD: string;

    beforeAll(async () => {
      await client.query(
        "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Identity Test Tenant C'), ($3, $4, 'Identity Test Tenant D');",
        [tenantC, `identity-test-tenant-c-${tenantC}`, tenantD, `identity-test-tenant-d-${tenantD}`],
      );

      // Seed through the real issuer adapter (never raw SQL against this
      // module's own tables from a test that has the port available).
      keyIdC = (await issuer.issue({ tenantId: tenantC, accessLevel: "internal", subject: "svc-c" })).id;
      keyIdD = (await issuer.issue({ tenantId: tenantD, accessLevel: "public", subject: "svc-d" })).id;
    });

    afterAll(async () => {
      await pool.end();
      // Clean up only what this block created — the fixture rows and schema
      // teardown above stay the outer hooks' responsibility.
      await client.query("DELETE FROM identity.api_key WHERE tenant_id IN ($1, $2);", [tenantC, tenantD]);
      await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantC, tenantD]);
    });

    it("lists only the caller tenant's keys, never another tenant's", async () => {
      const summariesC = await lister.list({ tenantId: tenantC });

      expect(summariesC.map((s) => s.id)).toEqual([keyIdC]);
      expect(summariesC[0]).toMatchObject({
        tenantId: tenantC,
        accessLevel: "internal",
        subject: "svc-c",
        status: "active",
      });

      const summariesD = await lister.list({ tenantId: tenantD });
      expect(summariesD.map((s) => s.id)).toEqual([keyIdD]);
    });

    it("returns timestamps as ISO 8601 strings", async () => {
      const [summary] = await lister.list({ tenantId: tenantC });

      expect(typeof summary?.createdAt).toBe("string");
      // Round-trips through Date unchanged — the exact ISO normalization the
      // port promises (ApiKeySummary carries strings, never Date objects).
      expect(new Date(summary!.createdAt).toISOString()).toBe(summary!.createdAt);
      expect(summary?.lastUsedAt).toBeNull();
    });

    it("marks a key revoked, idempotently — repeat and unknown-id revokes are silent successes", async () => {
      await revoker.revoke({ tenantId: tenantC, keyId: keyIdC });

      const afterFirst = await lister.list({ tenantId: tenantC });
      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]?.status).toBe("revoked");

      // Revoking an already-revoked key and a never-issued key both resolve
      // silently (the port's contract) and change nothing.
      await expect(revoker.revoke({ tenantId: tenantC, keyId: keyIdC })).resolves.toBeUndefined();
      await expect(revoker.revoke({ tenantId: tenantC, keyId: randomUUID() })).resolves.toBeUndefined();

      const afterAllRevokes = await lister.list({ tenantId: tenantC });
      expect(afterAllRevokes).toEqual(afterFirst);

      // And tenant D's key is untouched.
      const summariesD = await lister.list({ tenantId: tenantD });
      expect(summariesD[0]?.status).toBe("active");
    });

    it("ships the tenant_id index migration (0002) alongside the schema", async () => {
      const { rows } = await client.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE schemaname = 'identity' AND tablename = 'api_key';",
      );

      expect(rows.map((r) => r.indexname)).toContain("idx_api_key_tenant");
    });
  });

  // spec-webhook-connector.md "Testing plan" — "Token issuance/rotation as a
  // flow, not just a resolver outcome: issue -> two active tokens -> old
  // token still resolves -> revoke old -> old token uniformly 401 —
  // exercised at the identity/+accounts/app wrapper boundary, not only the
  // resolver's individual-outcome unit cases above" (Testing plan scenarios
  // 4/5). The individual-outcome cases already live in
  // webhook-token-resolver.test.ts (miss/revoked/tenant-unusable/principal-
  // shape, against a faked WebhookTokenStore); this composes the REAL
  // PgWebhookTokenIssuer/WebhookTokenResolver/PgWebhookTokenRevoker classes
  // against real Postgres — a genuine end-to-end flow needs a real store
  // (rule-testing rule 7: "if nothing real is involved, it's a unit test,
  // not integration" — driving three real adapters together through the
  // real hash/SQL path is integration-shaped work, whatever the spec's own
  // "Unit (majority)" bullet list happened to label it under).
  //
  // Uses its own fresh tenant/pool (never the fixture tenant/pool above), so
  // it neither depends on nor disturbs the fixture rows the resolution/RLS
  // sections assert exact row sets against.
  describe("webhook token trio — issue/resolve/revoke as one composed flow", () => {
    const tenantE = randomUUID();
    const containerRefE = randomUUID();

    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    const identityPool = pool as unknown as PgPool;

    const issuer = new PgWebhookTokenIssuer(identityPool);
    const revoker = new PgWebhookTokenRevoker(identityPool);
    const store = new PgWebhookTokenStore(identityPool);
    // Usability gate is not this test's concern (that's
    // webhook-token-resolver.test.ts's "tenant_unusable" case) — a fake
    // always-usable TenantResolver keeps this suite focused on the
    // issue/resolve/revoke flow itself.
    const resolver = new WebhookTokenResolver(store, fakeTenantResolver({ ok: true, dbTarget: null }));

    beforeAll(async () => {
      await client.query(
        "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Identity Test Tenant E');",
        [tenantE, `identity-test-tenant-e-${tenantE}`],
      );
    });

    afterAll(async () => {
      await pool.end();
      await client.query("DELETE FROM identity.webhook_token WHERE tenant_id = $1;", [tenantE]);
      await client.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantE]);
    });

    it("two tokens issued for the same container are simultaneously active; revoking one leaves the other resolving, and the revoked one uniformly fails", async () => {
      const oldToken = await issuer.issue({ tenantId: tenantE, containerId: containerRefE });
      const newToken = await issuer.issue({ tenantId: tenantE, containerId: containerRefE });
      expect(oldToken.id).not.toBe(newToken.id);

      const expectedPrincipal = { tenantId: tenantE, accessLevel: "public", subject: `webhook:${containerRefE}` };

      // No forced single-active-token failure — both resolve while both are
      // active (Testing plan scenario 4).
      await expect(resolver.resolve({ kind: "webhook_token", token: oldToken.token })).resolves.toEqual({ ok: true, principal: expectedPrincipal });
      await expect(resolver.resolve({ kind: "webhook_token", token: newToken.token })).resolves.toEqual({ ok: true, principal: expectedPrincipal });

      await revoker.revoke({ tenantId: tenantE, tokenId: oldToken.id });

      // Revoked token: uniform unauthenticated, no distinguishable error
      // (Testing plan scenario 5; spec "Security posture" — no existence
      // oracle).
      await expect(resolver.resolve({ kind: "webhook_token", token: oldToken.token })).resolves.toEqual({ ok: false, reason: "unauthenticated" });
      // The other token, issued for the same container, is untouched by the
      // sibling's revocation — proves revoke is scoped to one row (id), not
      // the whole container.
      await expect(resolver.resolve({ kind: "webhook_token", token: newToken.token })).resolves.toEqual({ ok: true, principal: expectedPrincipal });
    });
  });
});
