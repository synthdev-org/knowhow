// The per-adapter integration suite for wiki/'s new
// wiki.confluence_export_page_map table (docs/plans/plan-complete-wiki.md
// Phase 5 — "proves RLS on the new table"). Real dependency only
// (rule-testing rule 7) — connects to the actual compose Postgres container
// and applies wiki/'s OWN real migration files verbatim (readFileSync, not a
// hand-copied duplicate), mirrors
// pg-confluence-export-config-store.integration.test.ts's own conventions
// for the sibling table this same phase's lease-claim race case lives in.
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

import { PgConfluenceExportPageMapStore } from "./pg-confluence-export-page-map-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_tenant_config.sql",
  "migrations/0002_create_page.sql",
  "migrations/0003_create_redirect.sql",
  "migrations/0004_create_structure_change_proposal.sql",
  "migrations/0005_create_structure_observation.sql",
  "migrations/0006_create_confluence_export_config.sql",
  "migrations/0007_create_confluence_export_page_map.sql",
].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "wiki_confluence_export_page_map_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SET_LOCAL_TENANT_ID_SQL = "SELECT set_config('app.tenant_id', $1, true)";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

describe("wiki/adapters/postgres — wiki.confluence_export_page_map, real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // wiki/ owns this schema exclusively (architecture rule 11) — full
    // schema drop/recreate is idempotent across repeated local runs.
    await setupClient.query("DROP SCHEMA IF EXISTS wiki CASCADE;");
    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT USAGE ON SCHEMA wiki TO ${ROLE};`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON wiki.confluence_export_page_map TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS wiki CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates wiki.confluence_export_page_map with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'wiki' AND c.relname = 'confluence_export_page_map';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgConfluenceExportPageMapStore — CRUD against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const store = new PgConfluenceExportPageMapStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    it("get returns null when nothing is mapped yet", async () => {
      const tenantId = randomUUID();
      expect(await store.get(tenantId, randomUUID())).toBeNull();
    });

    it("upsert inserts a new mapping, readable back via get", async () => {
      const tenantId = randomUUID();
      const wikiPageId = randomUUID();

      const created = await store.upsert({ tenantId, wikiPageId, confluencePageId: "cf-1", confluenceVersion: 1 });
      expect(created.confluencePageId).toBe("cf-1");
      expect(created.confluenceVersion).toBe(1);

      const found = await store.get(tenantId, wikiPageId);
      expect(found).toEqual(created);
    });

    it("upsert on the same (tenantId, wikiPageId) replaces the confluencePageId/version, never duplicates", async () => {
      const tenantId = randomUUID();
      const wikiPageId = randomUUID();

      await store.upsert({ tenantId, wikiPageId, confluencePageId: "cf-1", confluenceVersion: 1 });
      const updated = await store.upsert({ tenantId, wikiPageId, confluencePageId: "cf-1", confluenceVersion: 2 });

      expect(updated.confluenceVersion).toBe(2);
      const found = await store.get(tenantId, wikiPageId);
      expect(found?.confluenceVersion).toBe(2);
    });

    it("deleteAllForTenant clears every mapped page for the tenant, leaving other tenants untouched", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const pageA1 = randomUUID();
      const pageA2 = randomUUID();
      const pageB1 = randomUUID();

      await store.upsert({ tenantId: tenantA, wikiPageId: pageA1, confluencePageId: "cf-a1", confluenceVersion: 1 });
      await store.upsert({ tenantId: tenantA, wikiPageId: pageA2, confluencePageId: "cf-a2", confluenceVersion: 1 });
      await store.upsert({ tenantId: tenantB, wikiPageId: pageB1, confluencePageId: "cf-b1", confluenceVersion: 1 });

      await store.deleteAllForTenant(tenantA);

      expect(await store.get(tenantA, pageA1)).toBeNull();
      expect(await store.get(tenantA, pageA2)).toBeNull();
      expect(await store.get(tenantB, pageB1)).not.toBeNull();
    });

    it("deleteAllForTenant is a safe no-op for a tenant with no mapped pages", async () => {
      await expect(store.deleteAllForTenant(randomUUID())).resolves.toBeUndefined();
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const pageA = randomUUID();
    const pageB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO wiki.confluence_export_page_map (tenant_id, wiki_page_id, confluence_page_id, confluence_version)
         VALUES ($1, $3, 'cf-a', 1), ($2, $4, 'cf-b', 1);`,
        [tenantA, tenantB, pageA, pageB],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ confluence_page_id: string }>(
          `SELECT confluence_page_id FROM wiki.confluence_export_page_map WHERE confluence_page_id IN ('cf-a', 'cf-b');`,
        );

        expect(rows).toEqual([{ confluence_page_id: "cf-a" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(
          setupClient.query(`SELECT confluence_page_id FROM wiki.confluence_export_page_map WHERE confluence_page_id = 'cf-a';`),
        ).rejects.toThrow();
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });
  });
});
