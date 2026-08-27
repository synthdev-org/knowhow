// The one per-adapter integration suite for PostgresTenantLicenseStore
// (rule-testing rule 7 — real dependency only, never a mock). Applies
// licensing/'s OWN real migration file verbatim (not a hand-copied
// duplicate), same discipline as
// packages/identity/src/adapters/postgres/identity-resolution.integration.test.ts,
// so this suite proves the artifact that actually ships.
//
// Requires a real `tenancy.tenant` row to satisfy `licensing.tenant_state`'s
// FK — seeded from tenancy/'s own real migration file, read verbatim,
// mirroring identity/'s exact "never hand-copy the shipped artifact"
// convention for its own FK fixture.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PgPool } from "./postgres-tenant-license-store.js";
import { PostgresTenantLicenseStore } from "./postgres-tenant-license-store.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LICENSING_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0002_create_tenant_state.sql");
// tenancy/'s own real migration — read verbatim (same convention as
// identity/'s integration suite) rather than hand-rolled, so this suite's FK
// fixture is never a second, divergent definition of a table licensing/
// doesn't own.
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const ISOLATION_PROBE_ROLE = "licensing_tenant_state_isolation_test_role";

/** `DROP ROLE IF EXISTS` alone fails with "some objects depend on it" if the
 * role still holds any GRANT — `DROP OWNED BY ... CASCADE` revokes/drops
 * everything owned by or granted to the role first, so this is safe to call
 * both as a defensive pre-reset and as real teardown. `DROP OWNED BY` itself
 * throws "role does not exist" for a role that was never created, hence the
 * existence check. */
async function dropIsolationProbeRole(client: Client): Promise<void> {
  const { rows } = await client.query<{ exists: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists",
    [ISOLATION_PROBE_ROLE],
  );
  if (rows[0]?.exists) {
    await client.query(`DROP OWNED BY ${ISOLATION_PROBE_ROLE} CASCADE;`);
    await client.query(`DROP ROLE ${ISOLATION_PROBE_ROLE};`);
  }
}

describe("PostgresTenantLicenseStore — real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  const pool = new Pool({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });
  // pg's Pool satisfies this adapter's minimal PgPool shape (connect() ->
  // query/release) — same cast identity/'s own integration suite uses for
  // its equivalent pool type.
  const licensingPool = pool as unknown as PgPool;
  const store = new PostgresTenantLicenseStore(licensingPool);

  beforeAll(async () => {
    await client.connect();

    // licensing/ owns exactly this schema's tenant_state table (architecture
    // rule 11) — schema-create itself is a different engineer's migration
    // (0001_*.sql), not repeated here; ensure a clean CREATE SCHEMA exists
    // for idempotency across repeated local runs.
    await client.query("CREATE SCHEMA IF NOT EXISTS licensing;");
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");

    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Licensing Test Tenant A'), ($3, $4, 'Licensing Test Tenant B');",
      [tenantA, `licensing-test-tenant-a-${tenantA}`, tenantB, `licensing-test-tenant-b-${tenantB}`],
    );

    // The exact production artifact — read and applied verbatim.
    await client.query(readFileSync(LICENSING_MIGRATION_PATH, "utf-8"));

    // Postgres superusers (the compose/CI connection role, created via
    // POSTGRES_USER, is a superuser) always bypass RLS regardless of
    // FORCE — same fact packages/tenancy's own
    // rls-isolation.integration.test.ts documents and works around. The
    // cross-tenant isolation test below therefore runs as this disposable,
    // non-owner, non-superuser NOLOGIN role instead (reached only via
    // `SET LOCAL ROLE` from this superuser connection), so it exercises the
    // *policy*, not a connection that would bypass it regardless.
    //
    // `dropIsolationProbeRole` uses `DROP OWNED BY ... CASCADE` before
    // `DROP ROLE` — a bare `DROP ROLE IF EXISTS` fails with "some objects
    // depend on it" if the role still holds any GRANT (e.g. a schema-level
    // USAGE grant left behind by an interrupted prior run), so this is both
    // this beforeAll's defensive reset AND afterAll's real teardown.
    await dropIsolationProbeRole(client);
    await client.query(`CREATE ROLE ${ISOLATION_PROBE_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA licensing TO ${ISOLATION_PROBE_ROLE};`);
    await client.query(`GRANT SELECT ON licensing.tenant_state TO ${ISOLATION_PROBE_ROLE};`);
  });

  afterAll(async () => {
    await pool.end();
    await client.query("DROP TABLE IF EXISTS licensing.tenant_state CASCADE;");
    await client.query("DROP FUNCTION IF EXISTS licensing.tenant_ids_with_state(UUID[]);");
    await dropIsolationProbeRole(client);
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await client.end();
  });

  it("returns null when there is no row for the tenant (correct tenant context set)", async () => {
    await expect(store.read(tenantA)).resolves.toBeNull();
  });

  it("round-trips a written state through read", async () => {
    const state = {
      notValidSince: new Date("2026-03-01T00:00:00.000Z"),
      notValidReason: "subscription_lapsed" as const,
    };

    await store.write(tenantB, state);

    await expect(store.read(tenantB)).resolves.toEqual(state);
  });

  it("upserts on a second write rather than erroring on the primary key conflict", async () => {
    await store.write(tenantB, { notValidSince: new Date("2026-03-01T00:00:00.000Z"), notValidReason: "subscription_lapsed" });
    const updated = { notValidSince: new Date("2026-04-15T00:00:00.000Z"), notValidReason: "suspended" as const };

    await store.write(tenantB, updated);

    await expect(store.read(tenantB)).resolves.toEqual(updated);
  });

  it("FORCE ROW LEVEL SECURITY actually isolates tenants at the database level (not just this adapter's own scoping)", async () => {
    // Exercises a REAL cross-tenant leak attempt: bypasses this adapter
    // entirely and issues a raw query directly, scoped to tenant A, asking
    // for tenant B's row. Proves the RLS policy itself blocks this, not
    // merely that PostgresTenantLicenseStore always passes the tenant id it
    // was given as the WHERE predicate too.
    await store.write(tenantB, { notValidSince: new Date(), notValidReason: "trial_expired" });

    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${ISOLATION_PROBE_ROLE};`);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

      const { rows } = await client.query("SELECT * FROM licensing.tenant_state WHERE tenant_id = $1;", [
        tenantB,
      ]);

      expect(rows).toEqual([]);
    } finally {
      await client.query("COMMIT");
    }
  });
});

// The `assertTenantContext` self-check (RlsTenantMismatchError) cannot be
// forced through the public read()/write() API against a correctly-behaving
// real Postgres connection — `set_config`/`current_setting` always
// round-trip faithfully on a real connection, so there is no real-Postgres
// way to make them disagree. That branch is exercised directly against a
// faked misbehaving connection instead, in
// postgres-tenant-license-store.test.ts (rule-testing rule 9 — edge cases
// live in unit tests, at the cheapest layer that can exercise them).
