// Integration tests for tools/delete-cross-tenant-links.ts (docs/rules/rule-testing.md rule 7 —
// real Postgres, dedicated test DB; docs/plans/plan-workstream-d.md Phase 2's own "Integration
// (real Postgres, rule 7)" testing brief for the audit toolchain). Mirrors tools/migrate-oidc-
// to-tier1-sso.integration.test.ts's own real-role, real-migration-application pattern — the one
// difference is that this toolchain's role-creation SQL (grant-cross-tenant-audit.sql.j2) is
// checked into THIS repo (infra/ansible/roles/cross-tenant-audit/templates/), not a private
// sibling repo, so there is no `describe.skipIf(!ENTERPRISE_PREREQS_AVAILABLE)`-style gate here —
// this suite always runs given a real Postgres connection.
//
// Requires the `postgres` compose service up (POSTGRES_* env vars, same convention every other
// *.integration.test.ts file in this repo already uses). First executed against real Postgres
// 2026-10-12, which surfaced a GRANT-then-REVOKE ordering bug in
// grant-cross-tenant-audit.sql.j2 (fixed there) — see that template's own comment.
//
// Requires: packages/tenancy's 0001_create_tenant.sql, packages/indexing's
// 0008_create_entities.sql / 0009_create_links.sql / 0018_create_cross_tenant_link_backup.sql
// (read from disk, real files — never a hand-copied schema duplicate), and the real, checked-in
// infra/ansible/roles/cross-tenant-audit/templates/grant-cross-tenant-audit.sql.j2 (verified
// during this task to contain ZERO Jinja `{{ }}` placeholders — it is plain, directly-runnable
// SQL despite the `.j2` extension, same as every other role-grant template this repo's own
// integration suites already apply raw).

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CROSS_TENANT_AUDIT_READER_ROLE,
  queryFlaggedLinksForTenant,
  writeFindingsFile,
  type FlaggedLink,
} from "./detect-cross-tenant-links.js";
import {
  CROSS_TENANT_DELETE_ROLE,
  deleteFlaggedLinksForTenant,
  groupFindingsByTenant,
  loadFindingsFile,
  runDeletion,
} from "./delete-cross-tenant-links.js";
import { withRoleScopedTenantTransaction } from "./migrate-oidc-to-tier1-sso.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);
const INDEXING_MIGRATIONS_DIR = path.join(CURRENT_DIR, "../packages/indexing/src/adapters/postgres/migrations");
// Only the three migrations this toolchain's own tables actually need (entities/links/
// cross_tenant_link_backup) — deliberately not the whole indexing migration set, since none of
// this toolchain's queries touch documents/chunks/embeddings/etc., and none of entities/links/
// cross_tenant_link_backup carries a real FK to any of those tables (0008/0009/0018's own header
// comments — polymorphic, no-FK convention throughout this family).
const INDEXING_MIGRATION_FILENAMES = ["0008_create_entities.sql", "0009_create_links.sql", "0018_create_cross_tenant_link_backup.sql"];

const GRANT_CROSS_TENANT_AUDIT_SQL_PATH = path.join(
  CURRENT_DIR,
  "../infra/ansible/roles/cross-tenant-audit/templates/grant-cross-tenant-audit.sql.j2",
);
const VERIFY_CROSS_TENANT_AUDIT_SQL_PATH = path.join(
  CURRENT_DIR,
  "../infra/ansible/roles/cross-tenant-audit/templates/verify-cross-tenant-audit-grants.sql.j2",
);

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/** Test-only, disposable role used SOLELY by the "RLS isolation on cross_tenant_link_backup
 *  itself" suite below — proving the table's OWN `tenant_isolation` policy (0018's own header
 *  comment) actually restricts visibility per tenant, independent of either toolchain role's
 *  deliberately narrow grants. Neither `cross_tenant_audit_reader` nor `cross_tenant_delete_only`
 *  is usable for this: the audit role has ZERO grant on this table at all (`REVOKE ALL ON
 *  cross_tenant_link_backup FROM cross_tenant_audit_reader`), and the delete role is INSERT-only
 *  (`REVOKE SELECT ... FROM cross_tenant_delete_only`) — by design, per this toolchain's own
 *  least-privilege posture (grant-cross-tenant-audit.sql.j2's own comments). Proving RLS itself
 *  (not either role's own narrower grant) needs a role that CAN read the table at all. */
const RLS_TEST_READER_ROLE = "cross_tenant_backup_rls_test_reader";

/** Asserts `sql` is rejected with a Postgres permission error, then rolls back to a savepoint so
 *  the surrounding transaction stays usable (a failed statement otherwise aborts it — SQLSTATE
 *  25P02 — and every later assertion in the same transaction would fail as cascade noise). */
async function expectPermissionDenied(client: PoolClient, sql: string, params: unknown[] = []): Promise<void> {
  await client.query("SAVEPOINT expect_denied");
  await expect(client.query(sql, params)).rejects.toThrow(/permission denied/);
  await client.query("ROLLBACK TO SAVEPOINT expect_denied");
}

function flaggedLinkFromRow(row: {
  id: string;
  tenant_id: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
  rel: string;
  weight: number;
  metadata: Record<string, unknown>;
  created_at: Date;
}): FlaggedLink {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    fromType: row.from_type,
    fromId: row.from_id,
    toType: row.to_type,
    toId: row.to_id,
    rel: row.rel,
    weight: row.weight,
    metadata: row.metadata,
    createdAt: row.created_at.toISOString(),
  };
}

describe("tools/delete-cross-tenant-links — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  let auditPool: Pool;
  let deletePool: Pool;

  beforeAll(async () => {
    await setupClient.connect();

    // Fresh schema every run (idempotency across repeated local runs — same convention as
    // migrate-oidc-to-tier1-sso.integration.test.ts's own beforeAll).
    await setupClient.query("DROP TABLE IF EXISTS cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");

    const { rows: tenancyRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }

    for (const filename of INDEXING_MIGRATION_FILENAMES) {
      await setupClient.query(readFileSync(path.join(INDEXING_MIGRATIONS_DIR, filename), "utf-8"));
    }
    // Defensive: confirm the migration set above is complete and in a stable order (matches
    // migrate-oidc-to-tier1-sso.integration.test.ts's own readdirSync-based sanity, adapted to
    // this suite's deliberately narrower fixed list rather than "every file in the directory").
    const availableMigrations = new Set(readdirSync(INDEXING_MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")));
    for (const filename of INDEXING_MIGRATION_FILENAMES) {
      if (!availableMigrations.has(filename)) {
        throw new Error(`delete-cross-tenant-links.integration.test.ts: expected migration ${filename} not found on disk`);
      }
    }

    // The real, checked-in role-creation SQL (this repo's own, not a sibling-repo dependency —
    // see this file's own header comment). Idempotent (grant-cross-tenant-audit.sql.j2's own
    // header comment: "safe to re-run on every deploy") and grants both NOLOGIN roles to
    // CURRENT_USER, i.e. to the very POSTGRES_USER this suite's own pools connect as below — so
    // `SET LOCAL ROLE <role>` succeeds without a second, separately provisioned login credential.
    await setupClient.query(readFileSync(GRANT_CROSS_TENANT_AUDIT_SQL_PATH, "utf-8"));

    // Disposable RLS-proving role (see its own doc comment above) — created here, dropped in
    // afterAll, granted ONLY what it needs (SELECT on the one table) and nothing else.
    await setupClient.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${RLS_TEST_READER_ROLE}') THEN
          CREATE ROLE ${RLS_TEST_READER_ROLE} NOLOGIN;
        END IF;
      END
      $$;
    `);
    await setupClient.query(`GRANT ${RLS_TEST_READER_ROLE} TO CURRENT_USER;`);
    await setupClient.query(`GRANT SELECT ON cross_tenant_link_backup TO ${RLS_TEST_READER_ROLE};`);

    auditPool = new Pool(PG_CONNECTION);
    deletePool = new Pool(PG_CONNECTION);
  });

  afterAll(async () => {
    await auditPool?.end();
    await deletePool?.end();

    // Best-effort role cleanup — every CREATE ROLE/GRANT above is idempotent regardless, so a
    // failure here doesn't threaten a later run's correctness (same posture migrate-oidc-to-
    // tier1-sso.integration.test.ts's own afterAll already documents).
    await setupClient.query(`DROP OWNED BY ${CROSS_TENANT_AUDIT_READER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${CROSS_TENANT_AUDIT_READER_ROLE};`).catch(() => {});
    await setupClient.query(`DROP OWNED BY ${CROSS_TENANT_DELETE_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${CROSS_TENANT_DELETE_ROLE};`).catch(() => {});
    await setupClient.query(`DROP OWNED BY ${RLS_TEST_READER_ROLE} CASCADE;`).catch(() => {});
    await setupClient.query(`DROP ROLE IF EXISTS ${RLS_TEST_READER_ROLE};`).catch(() => {});

    await setupClient.query("DROP TABLE IF EXISTS cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS links CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS entities CASCADE;");
    await setupClient.end();
  });

  /** Seeds one genuine cross-tenant leak for `tenantId` (the link's own tenant) referencing an
   *  entity that actually lives in `otherTenantId` — the exact RLS-invisible-but-real shape
   *  detect-cross-tenant-links.ts's own anti-join is designed to catch (that file's own header
   *  comment). Also seeds one intra-tenant "control" entity+link entirely within `otherTenantId`,
   *  which must NEVER be touched by anything this suite does to `tenantId`'s own flagged row —
   *  this is the fixture the "no other tenant's rows touched" assertions below check against.
   *  Inserted via the privileged `setupClient` (a superuser in the local/CI Postgres image, so
   *  RLS/FORCE ROW LEVEL SECURITY does not apply to these seed writes) — mirrors this plan's own
   *  "seed one genuine cross-tenant links row via a privileged connection" testing brief. */
  async function seedCrossTenantLeak(
    tenantId: string,
    otherTenantId: string,
  ): Promise<{ leakedLink: FlaggedLink; controlLinkId: string }> {
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Leak Owner Tenant');", [
      tenantId,
      `leak-owner-${tenantId}`,
    ]);
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'External Entity Owner Tenant');", [
      otherTenantId,
      `external-owner-${otherTenantId}`,
    ]);

    const ownEntityId = randomUUID();
    await setupClient.query(
      "INSERT INTO entities (id, tenant_id, type, name) VALUES ($1, $2, 'symbol', 'ownFunction')",
      [ownEntityId, tenantId],
    );

    const externalEntityId = randomUUID();
    await setupClient.query(
      "INSERT INTO entities (id, tenant_id, type, name) VALUES ($1, $2, 'symbol', 'externalFunction')",
      [externalEntityId, otherTenantId],
    );

    // The genuine leak: a `links` row owned by `tenantId` whose `to_id` references an entity
    // that only exists in `otherTenantId` — under RLS, `tenantId`'s own session can never see
    // `externalEntityId`'s row in `entities`, which is exactly what the anti-join detects.
    const leakedLinkId = randomUUID();
    const { rows: leakedRows } = await setupClient.query(
      `INSERT INTO links (id, tenant_id, from_type, from_id, to_type, to_id, rel, weight, metadata)
       VALUES ($1, $2, 'entity', $3, 'entity', $4, 'calls', 1, '{}'::jsonb)
       RETURNING id, tenant_id, from_type, from_id, to_type, to_id, rel, weight, metadata, created_at`,
      [leakedLinkId, tenantId, ownEntityId, externalEntityId],
    );

    // Control row: entirely within `otherTenantId` (both sides resolve under its own RLS scope)
    // — never flagged, never touched by any operation this suite performs against `tenantId`.
    const controlLinkId = randomUUID();
    const controlTargetEntityId = randomUUID();
    await setupClient.query(
      "INSERT INTO entities (id, tenant_id, type, name) VALUES ($1, $2, 'symbol', 'controlTarget')",
      [controlTargetEntityId, otherTenantId],
    );
    await setupClient.query(
      `INSERT INTO links (id, tenant_id, from_type, from_id, to_type, to_id, rel, weight, metadata)
       VALUES ($1, $2, 'entity', $3, 'entity', $4, 'calls', 1, '{}'::jsonb)`,
      [controlLinkId, otherTenantId, externalEntityId, controlTargetEntityId],
    );

    return { leakedLink: flaggedLinkFromRow(leakedRows[0]), controlLinkId };
  }

  describe("real audit-then-delete round trip", () => {
    it("dry run deletes nothing against the real DB; --confirm deletes exactly the flagged row, backs it up first, and never touches the other tenant's control row", async () => {
      const tenantId = randomUUID();
      const otherTenantId = randomUUID();
      const { leakedLink, controlLinkId } = await seedCrossTenantLeak(tenantId, otherTenantId);

      // --- Run the REAL audit script's own exported read against the real, RLS-scoped,
      // non-BYPASSRLS audit role — proves the anti-join actually flags this seeded leak. ---
      const flaggedLinks = await queryFlaggedLinksForTenant(auditPool, tenantId);
      expect(flaggedLinks).toEqual([leakedLink]);

      // --- Write a REAL findings file via the audit script's own exported writeFindingsFile —
      // never a hand-built substitute — so this suite exercises the actual checksum/shape the
      // deletion script's own loadFindingsFile expects. ---
      const findingsDir = mkdtempSync(path.join(tmpdir(), "cross-tenant-findings-test-"));
      try {
        const { filePath } = writeFindingsFile(findingsDir, flaggedLinks, () => new Date("2026-09-26T00:00:00.000Z"));

        // --- Dry run: load + group, but never call runDeletion/deleteFlaggedLinksForTenant at
        // all (mirrors main()'s own `if (!args.confirm)` branch) — assert the real DB is
        // unchanged. ---
        const dryRunFindingsFile = loadFindingsFile(filePath);
        const dryRunGrouped = groupFindingsByTenant(dryRunFindingsFile.findings);
        expect(dryRunGrouped.get(tenantId)).toEqual([leakedLink]);

        const { rows: linksBeforeConfirm } = await setupClient.query("SELECT id FROM links WHERE id = $1", [leakedLink.id]);
        expect(linksBeforeConfirm).toHaveLength(1); // dry run made zero mutation calls — still there.
        const { rows: backupBeforeConfirm } = await setupClient.query(
          "SELECT id FROM cross_tenant_link_backup WHERE tenant_id = $1",
          [tenantId],
        );
        expect(backupBeforeConfirm).toHaveLength(0); // no backup written on the dry-run path either.

        // --- --confirm: the real deletion path, against the real delete-only role. ---
        const confirmFindingsFile = loadFindingsFile(filePath); // re-verifies the checksum, same as a real second invocation would.
        const confirmGrouped = groupFindingsByTenant(confirmFindingsFile.findings);
        const results = await runDeletion(confirmGrouped, (tid, links) => deleteFlaggedLinksForTenant(deletePool, tid, links));

        expect(results).toEqual([{ tenantId, ok: true, deletedCount: 1 }]);

        // The flagged row is gone.
        const { rows: linksAfterConfirm } = await setupClient.query("SELECT id FROM links WHERE id = $1", [leakedLink.id]);
        expect(linksAfterConfirm).toHaveLength(0);

        // The backup was written FIRST (this file's own header comment on backupAndDeleteTenantLinks
        // — a precondition, not best-effort) — proven here at the real-DB level: the backup row
        // exists, carrying the exact original row content, and the delete above only succeeded
        // because that write itself succeeded (a failed backup write aborts the whole transaction
        // before any DELETE is ever issued — see this script's own backupAndDeleteTenantLinks).
        const { rows: backupAfterConfirm } = await setupClient.query<{ tenant_id: string; source_table: string; row_data: unknown }>(
          "SELECT tenant_id, source_table, row_data FROM cross_tenant_link_backup WHERE tenant_id = $1",
          [tenantId],
        );
        expect(backupAfterConfirm).toHaveLength(1);
        expect(backupAfterConfirm[0]!.source_table).toBe("links");
        expect(backupAfterConfirm[0]!.row_data).toEqual(JSON.parse(JSON.stringify(leakedLink)));

        // No other tenant's rows touched: otherTenantId's control link + its own backup rows are
        // both completely untouched.
        const { rows: controlLinkAfter } = await setupClient.query("SELECT id FROM links WHERE id = $1", [controlLinkId]);
        expect(controlLinkAfter).toHaveLength(1);
        const { rows: otherTenantBackupRows } = await setupClient.query(
          "SELECT id FROM cross_tenant_link_backup WHERE tenant_id = $1",
          [otherTenantId],
        );
        expect(otherTenantBackupRows).toHaveLength(0);
      } finally {
        rmSync(findingsDir, { recursive: true, force: true });
      }
    });
  });

  describe("role-scope rejection — mirrors tools/migrate-oidc-to-tier1-sso.integration.test.ts's own established pattern for this risk class", () => {
    it("the delete-only role cannot issue a full-row SELECT against links — only column-level SELECT(id), which Postgres itself enforces", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Delete Role Scope Tenant');", [
        tenantId,
        `delete-role-scope-${tenantId}`,
      ]);

      await withRoleScopedTenantTransaction(deletePool, CROSS_TENANT_DELETE_ROLE, tenantId, async (client) => {
        await expectPermissionDenied(client, "SELECT * FROM links LIMIT 1");
        // Column-level SELECT(id) — the one grant this role DOES have (the minimum Postgres
        // requires to target rows in `DELETE ... WHERE id = ANY($1)`) — still succeeds.
        await expect(client.query("SELECT id FROM links LIMIT 1")).resolves.toBeDefined();
      });
    });

    it("the audit (read-only) role cannot issue a DELETE against links", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Audit Role Scope Tenant');", [
        tenantId,
        `audit-role-scope-${tenantId}`,
      ]);

      await withRoleScopedTenantTransaction(auditPool, CROSS_TENANT_AUDIT_READER_ROLE, tenantId, async (client) => {
        await expectPermissionDenied(client, "DELETE FROM links WHERE id = $1", [randomUUID()]);
        // Full-row SELECT — the one grant this role DOES have — still succeeds.
        await expect(client.query("SELECT * FROM links LIMIT 1")).resolves.toBeDefined();
      });
    });

    it("the audit role has no grant at all on cross_tenant_link_backup (neither SELECT nor INSERT)", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Audit Backup Scope Tenant');", [
        tenantId,
        `audit-backup-scope-${tenantId}`,
      ]);

      await withRoleScopedTenantTransaction(auditPool, CROSS_TENANT_AUDIT_READER_ROLE, tenantId, async (client) => {
        await expectPermissionDenied(client, "SELECT * FROM cross_tenant_link_backup LIMIT 1");
        await expectPermissionDenied(
          client,
          "INSERT INTO cross_tenant_link_backup (tenant_id, source_table, row_data) VALUES ($1, 'links', '{}'::jsonb)",
          [tenantId],
        );
      });
    });

    it("the delete-only role cannot SELECT cross_tenant_link_backup (INSERT-only, per its own least-privilege grant)", async () => {
      const tenantId = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Delete Backup Scope Tenant');", [
        tenantId,
        `delete-backup-scope-${tenantId}`,
      ]);

      await withRoleScopedTenantTransaction(deletePool, CROSS_TENANT_DELETE_ROLE, tenantId, async (client) => {
        await expectPermissionDenied(client, "SELECT * FROM cross_tenant_link_backup LIMIT 1");
        await expect(
          client.query("INSERT INTO cross_tenant_link_backup (tenant_id, source_table, row_data) VALUES ($1, 'links', '{}'::jsonb)", [
            tenantId,
          ]),
        ).resolves.toBeDefined();
      });
    });

    it("verify-cross-tenant-audit-grants.sql.j2's own grants_ok check passes against the real grant-cross-tenant-audit.sql.j2 this suite just applied", async () => {
      const { rows } = await setupClient.query<{ grants_ok: boolean }>(readFileSync(VERIFY_CROSS_TENANT_AUDIT_SQL_PATH, "utf-8"));
      expect(rows[0]?.grants_ok).toBe(true);
    });
  });

  describe("RLS isolation on cross_tenant_link_backup itself (two tenants)", () => {
    it("a tenant's own RLS-scoped session reads only its own backup rows, never another tenant's", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Backup RLS Tenant A');", [
        tenantA,
        `backup-rls-a-${tenantA}`,
      ]);
      await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Backup RLS Tenant B');", [
        tenantB,
        `backup-rls-b-${tenantB}`,
      ]);

      const backupRowA = randomUUID();
      const backupRowB = randomUUID();
      await setupClient.query(
        "INSERT INTO cross_tenant_link_backup (id, tenant_id, source_table, row_data) VALUES ($1, $2, 'links', '{\"marker\":\"a\"}'::jsonb)",
        [backupRowA, tenantA],
      );
      await setupClient.query(
        "INSERT INTO cross_tenant_link_backup (id, tenant_id, source_table, row_data) VALUES ($1, $2, 'links', '{\"marker\":\"b\"}'::jsonb)",
        [backupRowB, tenantB],
      );

      // Uses the disposable RLS_TEST_READER_ROLE (this file's own doc comment on why neither
      // toolchain role can be reused for this) via the SAME withRoleScopedTenantTransaction
      // helper every other role-scoped read in this codebase already uses.
      await withRoleScopedTenantTransaction(auditPool, RLS_TEST_READER_ROLE, tenantA, async (client) => {
        const { rows } = await client.query<{ id: string }>("SELECT id FROM cross_tenant_link_backup");
        expect(rows.map((r) => r.id)).toEqual([backupRowA]);
      });

      await withRoleScopedTenantTransaction(auditPool, RLS_TEST_READER_ROLE, tenantB, async (client) => {
        const { rows } = await client.query<{ id: string }>("SELECT id FROM cross_tenant_link_backup");
        expect(rows.map((r) => r.id)).toEqual([backupRowB]);
      });
    });
  });
});
