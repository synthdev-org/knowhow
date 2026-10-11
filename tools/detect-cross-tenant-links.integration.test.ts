// Integration test for tools/detect-cross-tenant-links.ts (docs/rules/rule-testing.md rule 7 —
// real Postgres, never a mock; docs/plans/plan-workstream-d.md Phase 2's own "Tests" >
// Integration section: "seed one genuine cross-tenant links row via a privileged connection and
// confirm the tenant-scoped, non-BYPASSRLS audit role's anti-join flags it"). Requires the
// `postgres` compose service up (POSTGRES_* env vars — same convention every other
// *.integration.test.ts file in this repo already uses):
//
//   docker compose up -d --wait postgres
//
// NOT RUN in this environment (no Doppler-authenticated/compose Postgres reachable here) — this
// file is written to the same conventions as this repo's other *.integration.test.ts suites
// (migrate-oidc-to-tier1-sso.integration.test.ts, pg-reconciliation-source.integration.test.ts)
// but has not itself been executed. See this repo's `pnpm run test:integration` (vitest.integration
// .config.ts) once a real test Postgres is available.
//
// Schema setup: applies tenancy/'s own 0001_create_tenant.sql (needed only so the
// `GRANT USAGE ON SCHEMA tenancy` statement inside grant-cross-tenant-audit.sql.j2 below has a
// schema to grant against — this suite never calls `listAllTenantIds`/`PgTenantLister`, so no
// `tenancy.tenant` rows are actually seeded) plus indexing/'s own 0008_create_entities.sql,
// 0009_create_links.sql, and 0018_create_cross_tenant_link_backup.sql (the last purely because
// the real, checked-in grant SQL below references `cross_tenant_link_backup` in its own GRANT/
// REVOKE statements for the sibling delete-only role — same "apply the real migration, don't
// hand-roll a substitute" convention every sibling integration suite in this repo uses). Then
// applies the REAL, checked-in `infra/ansible/roles/cross-tenant-audit/templates/grant-cross-
// tenant-audit.sql.j2` (read from disk, not a hand-copied duplicate — same convention migrate-
// oidc-to-tier1-sso.integration.test.ts's own header comment establishes for its own
// grant-migration-roles.sql) to provision `cross_tenant_audit_reader` for real, so this suite
// proves the ACTUAL checked-in grant SQL produces a role whose anti-join enforces the leak
// detection this file's own header comment describes, not a hand-rolled substitute that could
// drift from it.
//
// The privileged setup connection (`setupClient`, using POSTGRES_USER) inserts fixture rows with
// no `SET LOCAL ROLE`/`app.tenant_id` at all — every sibling suite in this repo establishes that
// this connects as a superuser, which always bypasses RLS regardless of `FORCE ROW LEVEL
// SECURITY` (postgres-adapters.integration.test.ts's own header comment, point 3: "the compose/CI
// connection role is a superuser, which always bypasses RLS regardless of FORCE"). This is
// exactly the "privileged connection" this file's own task calls for.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CROSS_TENANT_AUDIT_READER_ROLE, queryFlaggedLinksForTenant } from "./detect-cross-tenant-links.js";
import { CROSS_TENANT_DELETE_ROLE } from "./delete-cross-tenant-links.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);
const ENTITIES_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/indexing/src/adapters/postgres/migrations/0008_create_entities.sql",
);
const LINKS_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/indexing/src/adapters/postgres/migrations/0009_create_links.sql",
);
const CROSS_TENANT_LINK_BACKUP_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/indexing/src/adapters/postgres/migrations/0018_create_cross_tenant_link_backup.sql",
);
const GRANT_CROSS_TENANT_AUDIT_SQL_PATH = path.join(
  CURRENT_DIR,
  "../infra/ansible/roles/cross-tenant-audit/templates/grant-cross-tenant-audit.sql.j2",
);

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

describe("tools/detect-cross-tenant-links — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  let pool: Pool;

  beforeAll(async () => {
    await setupClient.connect();

    // Fresh tables every run (idempotency across repeated local runs — same convention as every
    // sibling *.integration.test.ts file's own beforeAll in this repo).
    await setupClient.query("DROP TABLE IF EXISTS cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");

    // tenancy/'s own real, tracked migration — idempotent (CREATE SCHEMA/TABLE IF NOT EXISTS),
    // safe to apply unconditionally (this file's own header comment).
    await setupClient.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));

    // indexing/'s own real, tracked migrations — the actual schema this script reads/the grant
    // SQL below references.
    await setupClient.query(readFileSync(ENTITIES_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(LINKS_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(CROSS_TENANT_LINK_BACKUP_MIGRATION_PATH, "utf-8"));

    // The REAL, checked-in role-provisioning SQL (this file's own header comment) — running this
    // grants both NOLOGIN roles to CURRENT_USER (i.e. to POSTGRES_USER, the very role this
    // suite's own `pool` connects as below), so `SET LOCAL ROLE cross_tenant_audit_reader` can
    // succeed with no second, separately provisioned login credential — same membership-grant
    // shape grant-migration-roles.sql's own header comment documents for TIER1_MIGRATION_*.
    await setupClient.query(readFileSync(GRANT_CROSS_TENANT_AUDIT_SQL_PATH, "utf-8"));

    pool = new Pool(PG_CONNECTION);
  });

  afterAll(async () => {
    await pool?.end();
    await setupClient.query("DROP TABLE IF EXISTS cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");
    // Best-effort role cleanup — grant-cross-tenant-audit.sql.j2's own CREATE ROLE/GRANT
    // statements are idempotent regardless, so a failure here doesn't threaten a later run's
    // correctness (same posture migrate-oidc-to-tier1-sso.integration.test.ts's own afterAll
    // takes for its own two roles).
    await setupClient.query(`DROP OWNED BY ${CROSS_TENANT_AUDIT_READER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${CROSS_TENANT_AUDIT_READER_ROLE};`).catch(() => {});
    await setupClient.query(`DROP OWNED BY ${CROSS_TENANT_DELETE_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${CROSS_TENANT_DELETE_ROLE};`).catch(() => {});
    await setupClient.end();
  });

  it("cross_tenant_audit_reader is a real, non-superuser, non-BYPASSRLS role (precondition the anti-join relies on)", async () => {
    const { rows } = await setupClient.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1;",
      [CROSS_TENANT_AUDIT_READER_ROLE],
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  describe("a genuine cross-tenant links row, seeded via the privileged setup connection", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    let ownEntityId: string;
    let victimEntityId: string;
    let crossTenantLinkId: string;
    let sameTenantLinkId: string;

    beforeAll(async () => {
      // Tenant A's own, legitimate entity — used as the `from` side of both links rows below so
      // the leak signal is isolated to the `to` side alone.
      const ownEntity = await setupClient.query<{ id: string }>(
        `INSERT INTO entities (tenant_id, type, name) VALUES ($1, 'concept', 'tenant-a-own-concept') RETURNING id;`,
        [tenantA],
      );
      ownEntityId = ownEntity.rows[0]!.id;

      // Tenant A's own second entity — the target of a same-tenant, entirely legitimate link
      // (the negative control below: this must never be flagged).
      const ownTargetEntity = await setupClient.query<{ id: string }>(
        `INSERT INTO entities (tenant_id, type, name) VALUES ($1, 'concept', 'tenant-a-own-target') RETURNING id;`,
        [tenantA],
      );

      // Tenant B's entity — the "victim" this cross-tenant links row will (incorrectly) point
      // at. Owned entirely by tenant B; tenant A's RLS-scoped session must never see this row
      // directly, only its absence via the anti-join.
      const victimEntity = await setupClient.query<{ id: string }>(
        `INSERT INTO entities (tenant_id, type, name) VALUES ($1, 'concept', 'tenant-b-victim-concept') RETURNING id;`,
        [tenantB],
      );
      victimEntityId = victimEntity.rows[0]!.id;

      // The genuine cross-tenant leak: a `links` row OWNED BY tenant A (tenant_id = tenantA)
      // whose `to_id` references tenant B's entity. This is exactly the shape this file's own
      // header comment describes as "not achievable by application code going through normal
      // RLS-scoped writes" but perfectly possible via a privileged connection — modeling
      // whatever real bug (Phase 2's own cross-container name-matching, or any other future
      // producer) could someday write a row like this.
      const crossTenantLink = await setupClient.query<{ id: string }>(
        `INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel)
         VALUES ($1, 'entity', $2, 'entity', $3, 'refers_to') RETURNING id;`,
        [tenantA, ownEntityId, victimEntityId],
      );
      crossTenantLinkId = crossTenantLink.rows[0]!.id;

      // Negative control: a same-tenant, entirely legitimate links row — both sides resolve
      // under tenant A's own RLS scope. Must never be flagged (zero false positives at the real
      // Postgres/RLS level, not just in the pure `isLeakedLink` unit tests).
      const sameTenantLink = await setupClient.query<{ id: string }>(
        `INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel)
         VALUES ($1, 'entity', $2, 'entity', $3, 'refers_to') RETURNING id;`,
        [tenantA, ownEntityId, ownTargetEntity.rows[0]!.id],
      );
      sameTenantLinkId = sameTenantLink.rows[0]!.id;
    });

    it("the tenant-scoped, non-BYPASSRLS cross_tenant_audit_reader role's anti-join flags the cross-tenant row and ONLY that row", async () => {
      const flagged = await queryFlaggedLinksForTenant(pool, tenantA);

      expect(flagged).toHaveLength(1);
      expect(flagged[0]).toMatchObject({
        tenantId: tenantA,
        id: crossTenantLinkId,
        fromId: ownEntityId,
        toId: victimEntityId,
        rel: "refers_to",
      });

      // The negative control's id must never appear among the findings.
      expect(flagged.map((link) => link.id)).not.toContain(sameTenantLinkId);
    });

    it("tenant B's own audit pass sees no leak (it owns neither links row above)", async () => {
      const flagged = await queryFlaggedLinksForTenant(pool, tenantB);
      expect(flagged).toEqual([]);
    });
  });
});
