// The per-adapter integration suite for wiki/'s new
// wiki.confluence_export_config table (docs/plans/plan-complete-wiki.md
// Phase 4 — "Integration — one for pg-confluence-export-config-store.
// integration.test.ts (real Postgres, RLS blocks cross-tenant reads,
// encrypted-at-rest round-trip through real Postgres)"). Real dependency
// only (rule-testing rule 7) — connects to the actual compose Postgres
// container and applies wiki/'s OWN real migration files verbatim
// (readFileSync, not a hand-copied duplicate), mirrors
// pg-structure-store.integration.test.ts's own conventions for this same
// module (schema drop/recreate, disposable NOLOGIN role for the mandatory
// cross-tenant RLS section).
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

import { ConfluenceExportConfigAlreadyExistsError, ConfluenceExportConfigNotFoundError } from "../../app/errors.js";
import type { InsertConfluenceExportConfigRecord } from "../../domain/confluence-export-config.js";
import { PgConfluenceExportConfigStore } from "./pg-confluence-export-config-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_tenant_config.sql",
  "migrations/0002_create_page.sql",
  "migrations/0003_create_redirect.sql",
  "migrations/0004_create_structure_change_proposal.sql",
  "migrations/0005_create_structure_observation.sql",
  "migrations/0006_create_confluence_export_config.sql",
  "migrations/0008_create_confluence_export_config_active_tenant_ids_fn.sql",
].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "wiki_confluence_export_config_rls_test_role";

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

function insertInput(tenantId: string): InsertConfluenceExportConfigRecord {
  return {
    tenantId,
    baseUrl: "https://example.atlassian.net/wiki",
    spaceKey: "KB",
    rootPageId: "12345",
    apiTokenCiphertext: Buffer.from("nonce-ciphertext-authtag"),
  };
}

describe("wiki/adapters/postgres — wiki.confluence_export_config, real Postgres", () => {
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
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE ON wiki.confluence_export_config TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS wiki CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates wiki.confluence_export_config with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'wiki' AND c.relname = 'confluence_export_config';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgConfluenceExportConfigStore — CRUD against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const store = new PgConfluenceExportConfigStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    it("insert persists a row (status defaults active-per-caller-write, not the column DEFAULT) and round-trips the encrypted-at-rest ciphertext exactly", async () => {
      const tenantId = randomUUID();
      const input = insertInput(tenantId);

      const created = await store.insert(input);

      expect(created.tenantId).toBe(tenantId);
      expect(created.baseUrl).toBe(input.baseUrl);
      expect(created.spaceKey).toBe("KB");
      expect(created.rootPageId).toBe("12345");
      expect(created.status).toBe("active");
      expect(created.apiTokenCiphertext).toEqual(input.apiTokenCiphertext);
      expect(created.lastExportAt).toBeNull();
      expect(created.lastExportError).toBeNull();

      const refetched = await store.findByTenantId(tenantId);
      expect(refetched?.apiTokenCiphertext).toEqual(input.apiTokenCiphertext);

      // The stored bytes are opaque ciphertext, not the plaintext token —
      // this store never sees plaintext at all (the app layer encrypts
      // before calling insert), but this assertion is the closest a
      // Postgres-only integration test can get to proving "at rest" without
      // duplicating a cipher round-trip test that already lives elsewhere.
      const raw = await setupClient.query<{ api_token_ciphertext: Buffer }>(
        "SELECT api_token_ciphertext FROM wiki.confluence_export_config WHERE tenant_id = $1",
        [tenantId],
      );
      expect(raw.rows[0]?.api_token_ciphertext).toEqual(input.apiTokenCiphertext);
    });

    it("insert throws ConfluenceExportConfigAlreadyExistsError on a second insert for the same tenant", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));

      await expect(store.insert(insertInput(tenantId))).rejects.toBeInstanceOf(ConfluenceExportConfigAlreadyExistsError);
    });

    it("update replaces baseUrl/spaceKey/rootPageId/status and preserves the ciphertext when omitted", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(insertInput(tenantId));

      const updated = await store.update({
        tenantId,
        baseUrl: "https://renamed.atlassian.net/wiki",
        spaceKey: "KB2",
        rootPageId: "99999",
        status: "disabled",
      });

      expect(updated.baseUrl).toBe("https://renamed.atlassian.net/wiki");
      expect(updated.spaceKey).toBe("KB2");
      expect(updated.rootPageId).toBe("99999");
      expect(updated.status).toBe("disabled");
      expect(updated.apiTokenCiphertext).toEqual(created.apiTokenCiphertext);
    });

    it("update rotates the ciphertext when an explicit apiTokenCiphertext is provided", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));
      const rotated = Buffer.from("rotated-nonce-ciphertext-authtag");

      const updated = await store.update({
        tenantId,
        baseUrl: "https://example.atlassian.net/wiki",
        spaceKey: "KB",
        rootPageId: "12345",
        status: "active",
        apiTokenCiphertext: rotated,
      });

      expect(updated.apiTokenCiphertext).toEqual(rotated);
    });

    it("update throws ConfluenceExportConfigNotFoundError for a tenant with no row", async () => {
      await expect(
        store.update({ tenantId: randomUUID(), baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", status: "active" }),
      ).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
    });

    it("disable sets status to disabled; throws ConfluenceExportConfigNotFoundError for a tenant with no row", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));

      await store.disable(tenantId);
      const disabled = await store.findByTenantId(tenantId);
      expect(disabled?.status).toBe("disabled");

      await expect(store.disable(randomUUID())).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
    });

    it("findByTenantId returns null for a tenant with no row", async () => {
      expect(await store.findByTenantId(randomUUID())).toBeNull();
    });
  });

  describe("PgConfluenceExportConfigStore.listActiveTenantIds — cross-tenant SECURITY DEFINER read against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const store = new PgConfluenceExportConfigStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    // The mandatory proof this method exists at all (this file's header
    // comment + domain/confluence-export-config.ts's own doc comment on
    // this method): a plain SELECT against the base table, with no
    // app.tenant_id session variable set, is exactly what the table's own
    // FORCE ROW LEVEL SECURITY + tenant_isolation policy is designed to
    // block (see the "fails closed" case below in the mandatory RLS
    // section) — this method must still see every active tenant's row
    // regardless, via the SECURITY DEFINER function's function-owner
    // privilege, run with no BEGIN/SET LOCAL wrapping at all.
    it("returns active tenants across MULTIPLE tenants in one call, with no app.tenant_id session variable set", async () => {
      const activeTenantA = randomUUID();
      const activeTenantB = randomUUID();
      const disabledTenant = randomUUID();

      await store.insert(insertInput(activeTenantA));
      await store.insert(insertInput(activeTenantB));
      await store.insert(insertInput(disabledTenant));
      await store.disable(disabledTenant);

      const result = await store.listActiveTenantIds();

      expect(result).toEqual(expect.arrayContaining([activeTenantA, activeTenantB]));
      expect(result).not.toContain(disabledTenant);
    });

    it("excludes a disabled tenant even when it is the only row present", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));
      await store.disable(tenantId);

      expect(await store.listActiveTenantIds()).not.toContain(tenantId);
    });
  });

  describe("PgConfluenceExportConfigStore — export lease claim/release against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const store = new PgConfluenceExportConfigStore(pools, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    // docs/plans/plan-complete-wiki.md Phase 5's Tests subsection: "a
    // real-Postgres case for the atomic claim UPDATE ... RETURNING racing two
    // concurrent callers (only one wins)" — genuinely concurrent Postgres
    // transactions (two real connections via Promise.all), not a sequential
    // simulation, so this exercises real row-level locking/MVCC, not just the
    // WHERE clause's logic (already covered at the unit level above).
    it("only one of two concurrent claimExportLease calls for the same tenant wins", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));

      const [first, second] = await Promise.all([
        store.claimExportLease(tenantId, "2026-08-12T00:00:00.000Z", 60_000),
        store.claimExportLease(tenantId, "2026-08-12T00:00:00.500Z", 60_000),
      ]);

      const wins = [first, second].filter((result) => result !== null);
      expect(wins).toHaveLength(1);
    });

    it("claim -> release -> claim again succeeds (the lease is genuinely free after release)", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));

      const claimed = await store.claimExportLease(tenantId, "2026-08-12T00:00:00.000Z", 60_000);
      expect(claimed).not.toBeNull();
      expect(await store.claimExportLease(tenantId, "2026-08-12T00:00:01.000Z", 60_000)).toBeNull();

      await store.releaseExportLease(tenantId, "2026-08-12T00:00:00.000Z");

      expect(await store.claimExportLease(tenantId, "2026-08-12T00:00:02.000Z", 60_000)).not.toBeNull();
    });

    it("releaseExportLease is a no-op (fencing token mismatch) when the lease was already reclaimed", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));

      await store.claimExportLease(tenantId, "2026-08-12T00:00:00.000Z", 60_000);
      // Simulate the original claim going stale and a second caller
      // reclaiming it (past leaseDurationMs).
      const reclaimed = await store.claimExportLease(tenantId, "2026-08-12T01:00:00.000Z", 60_000);
      expect(reclaimed).not.toBeNull();

      // The FIRST (now-stale) caller's release must not clear the SECOND
      // caller's active claim.
      await store.releaseExportLease(tenantId, "2026-08-12T00:00:00.000Z");

      expect(await store.hasActiveLease(tenantId, "2026-08-12T01:00:01.000Z", 60_000)).toBe(true);
    });

    it("recordExportResult writes lastExportAt/lastExportError, readable back via findByTenantId", async () => {
      const tenantId = randomUUID();
      await store.insert(insertInput(tenantId));

      await store.recordExportResult(tenantId, "2026-08-12T00:05:00.000Z", "boom");
      const afterFailure = await store.findByTenantId(tenantId);
      expect(afterFailure?.lastExportError).toBe("boom");

      await store.recordExportResult(tenantId, "2026-08-12T00:10:00.000Z", null);
      const afterClean = await store.findByTenantId(tenantId);
      expect(afterClean?.lastExportError).toBeNull();
      expect(afterClean?.lastExportAt).toBe("2026-08-12T00:10:00.000Z");
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO wiki.confluence_export_config (tenant_id, base_url, space_key, root_page_id, api_token_ciphertext)
         VALUES ($1, 'https://a.atlassian.net', 'A', '1', 'ct-a'), ($2, 'https://b.atlassian.net', 'B', '1', 'ct-b');`,
        [tenantA, tenantB],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ space_key: string }>(
          `SELECT space_key FROM wiki.confluence_export_config WHERE space_key IN ('A', 'B');`,
        );

        expect(rows).toEqual([{ space_key: "A" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(setupClient.query(`SELECT space_key FROM wiki.confluence_export_config WHERE space_key = 'A';`)).rejects.toThrow();
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });
  });
});
