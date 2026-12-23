// The "connector_document_status integration test" (docs/specs/spec-manage-
// confluence-index.md Decision 2; docs/plans/plan-manage-confluence-
// index.md WP2's "Integration (few, one per adapter)" — "connector_
// document_status's Postgres adapter, against a real Postgres instance,
// correctly upserts on repeated writes for the same (tenant_id, source,
// source_id) and is scoped by RLS"). Real dependency only (rule-testing
// rule 7) — connects to the actual compose Postgres container and applies
// connectors/runtime's OWN real migration file verbatim (readFileSync, not
// a hand-copied duplicate), same convention as this package's own
// sync-state.integration.test.ts.
//
// Proves:
//   1. The migration applies; `connector_document_status` has FORCE ROW
//      LEVEL SECURITY.
//   2. `PgDocumentStatusStore.recordAttempt` behaves as a real ON CONFLICT
//      upsert on (tenant_id, source, source_id); a later FAILED attempt
//      never regresses an already-recorded `last_success_at` (the specific
//      real-SQL regression direction WP2's own prose promises and
//      `filter.needsAttentionOnly`'s correctness depends on).
//   3. `listByTenant`'s cursor-pagination returns no duplicate/missing rows
//      across a page boundary.
//   4. `filter.search` matches `title`/`space_key` via real `ILIKE`
//      (case-insensitivity, partial match); `filter.needsAttentionOnly`
//      correctly includes a never-succeeded row and a most-recently-failed
//      row, excluding a row whose last success equals its last attempt.
//   5. MANDATORY cross-tenant RLS case (tenancy's Phase-1 template, reused
//      verbatim): a missing `SET LOCAL` fails closed — never another
//      tenant's rows.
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
import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import type { RecordDocumentStatusAttemptInput } from "../../domain/document-status.js";
import { PgDocumentStatusStore } from "./pg-document-status-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0008_create_connector_document_status.sql");

const ROLE = "connector_document_status_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const SOURCE = "confluence";

function fixtureAttempt(overrides: Partial<RecordDocumentStatusAttemptInput> & { tenantId: string }): RecordDocumentStatusAttemptInput {
  return {
    source: SOURCE,
    sourceId: `acme-confluence:page-${randomUUID()}`,
    containerKey: "ARCH",
    spaceKey: "ARCH",
    title: "A page",
    attemptedAt: "2026-08-20T00:00:00.000Z",
    success: true,
    error: null,
    ...overrides,
  };
}

describe("connectors/runtime adapters/postgres — connector_document_status against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // connectors/runtime owns exactly this table (architecture rule 11) —
    // drop only its own table for idempotency across repeated local runs.
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query(readFileSync(MIGRATION_PATH, "utf-8"));

    // Disposable, NOLOGIN role for the RLS-enforcement section below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as sync-state.integration.test.ts.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE ON connector_document_status TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates connector_document_status with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'connector_document_status';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgDocumentStatusStore — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const store = new PgDocumentStatusStore(pools, tenantResolver);

    afterAll(async () => {
      await pool.end();
    });

    it("recordAttempt inserts a first row, and a second attempt for the same key updates it in place", async () => {
      const tenantId = randomUUID();
      const sourceId = `acme-confluence:page-${randomUUID()}`;

      await store.recordAttempt(fixtureAttempt({ tenantId, sourceId, containerKey: "ARCH", spaceKey: "ARCH" }));

      const firstPage = await store.listByTenant(tenantId, SOURCE, { limit: 10 });
      expect(firstPage.rows).toHaveLength(1);
      expect(firstPage.rows[0]).toMatchObject({ sourceId, containerKey: "ARCH", spaceKey: "ARCH" });

      await store.recordAttempt(
        fixtureAttempt({
          tenantId,
          sourceId,
          containerKey: "PRICING",
          spaceKey: "ARCH",
          attemptedAt: "2026-08-21T00:00:00.000Z",
        }),
      );

      const secondPage = await store.listByTenant(tenantId, SOURCE, { limit: 10 });
      expect(secondPage.rows).toHaveLength(1);
      expect(secondPage.rows[0]).toMatchObject({ sourceId, containerKey: "PRICING", spaceKey: "ARCH" });

      // Exactly one row exists for this key — the second attempt updated the
      // same row rather than inserting a duplicate.
      const { rows } = await setupClient.query(
        "SELECT count(*)::int AS n FROM connector_document_status WHERE tenant_id = $1 AND source_id = $2;",
        [tenantId, sourceId],
      );
      expect(rows[0]).toEqual({ n: 1 });
    });

    it("a successful attempt followed by a later FAILED attempt leaves last_success_at untouched while last_attempted_at/last_error advance to the failure", async () => {
      const tenantId = randomUUID();
      const sourceId = `acme-confluence:page-${randomUUID()}`;

      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId, success: true, attemptedAt: "2026-08-20T00:00:00.000Z" }),
      );

      const afterSuccess = await store.listByTenant(tenantId, SOURCE, { limit: 10 });
      expect(afterSuccess.rows[0]?.lastSuccessAt).toBe("2026-08-20T00:00:00.000000Z");

      await store.recordAttempt(
        fixtureAttempt({
          tenantId,
          sourceId,
          success: false,
          error: "confluence API timeout",
          attemptedAt: "2026-08-21T00:00:00.000Z",
        }),
      );

      const afterFailure = await store.listByTenant(tenantId, SOURCE, { limit: 10 });
      expect(afterFailure.rows).toHaveLength(1);
      const row = afterFailure.rows[0]!;
      // The real ON CONFLICT ... DO UPDATE's COALESCE must not null out the
      // earlier success — proving this against a faked store alone can't
      // catch a wrong SET/EXCLUDED clause (plan-review's testing pass).
      expect(row.lastSuccessAt).toBe("2026-08-20T00:00:00.000000Z");
      expect(row.lastAttemptedAt).toBe("2026-08-21T00:00:00.000000Z");
      expect(row.lastError).toBe("confluence API timeout");
    });

    it("clears last_error to NULL on a subsequent successful attempt", async () => {
      const tenantId = randomUUID();
      const sourceId = `acme-confluence:page-${randomUUID()}`;

      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId, success: false, error: "boom", attemptedAt: "2026-08-20T00:00:00.000Z" }),
      );
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId, success: true, attemptedAt: "2026-08-21T00:00:00.000Z" }),
      );

      const page = await store.listByTenant(tenantId, SOURCE, { limit: 10 });
      expect(page.rows[0]?.lastError).toBeNull();
      expect(page.rows[0]?.lastSuccessAt).toBe("2026-08-21T00:00:00.000000Z");
    });

    it("listByTenant's cursor-pagination returns no duplicate/missing rows across a page boundary", async () => {
      const tenantId = randomUUID();
      const sourceIds: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const sourceId = `acme-confluence:page-${randomUUID()}`;
        sourceIds.push(sourceId);
        await store.recordAttempt(
          fixtureAttempt({
            tenantId,
            sourceId,
            attemptedAt: `2026-08-2${i}T00:00:00.000Z`,
          }),
        );
      }

      const firstPage = await store.listByTenant(tenantId, SOURCE, { limit: 2 });
      expect(firstPage.rows).toHaveLength(2);
      expect(firstPage.nextCursor).toBeDefined();

      const secondPage = await store.listByTenant(tenantId, SOURCE, { limit: 2, cursor: firstPage.nextCursor });
      expect(secondPage.rows).toHaveLength(2);
      expect(secondPage.nextCursor).toBeDefined();

      const thirdPage = await store.listByTenant(tenantId, SOURCE, { limit: 2, cursor: secondPage.nextCursor });
      expect(thirdPage.rows).toHaveLength(1);
      expect(thirdPage.nextCursor).toBeUndefined();

      const allSourceIds = [...firstPage.rows, ...secondPage.rows, ...thirdPage.rows].map((r) => r.sourceId);
      expect(new Set(allSourceIds).size).toBe(5);
      expect(allSourceIds.sort()).toEqual([...sourceIds].sort());
    });

    it("filter.search matches title or space_key via real ILIKE — case-insensitive, partial match", async () => {
      const tenantId = randomUUID();
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: `acme-confluence:a-${randomUUID()}`, title: "Architecture Overview", spaceKey: "ENG" }),
      );
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: `acme-confluence:b-${randomUUID()}`, title: "Pricing plan", spaceKey: "ARCH" }),
      );
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: `acme-confluence:c-${randomUUID()}`, title: "Unrelated page", spaceKey: "SALES" }),
      );

      const page = await store.listByTenant(tenantId, SOURCE, { limit: 10, filter: { search: "arch" } });

      expect(page.rows).toHaveLength(2);
      expect(page.rows.map((r) => r.title).sort()).toEqual(["Architecture Overview", "Pricing plan"]);
    });

    it("filter.search treats literal ILIKE metacharacters (%, _) in the term as text, not wildcards", async () => {
      const tenantId = randomUUID();
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: `acme-confluence:a-${randomUUID()}`, title: "Q1_Report", spaceKey: "ENG" }),
      );
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: `acme-confluence:b-${randomUUID()}`, title: "Q1XReport", spaceKey: "ENG" }),
      );

      const page = await store.listByTenant(tenantId, SOURCE, { limit: 10, filter: { search: "Q1_Report" } });

      expect(page.rows.map((r) => r.title)).toEqual(["Q1_Report"]);
    });

    it("filter.needsAttentionOnly includes never-succeeded and most-recently-failed rows, excludes a row whose success equals its last attempt", async () => {
      const tenantId = randomUUID();

      const neverAttempted = `acme-confluence:never-${randomUUID()}`;
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: neverAttempted, success: false, error: "boom", attemptedAt: "2026-08-20T00:00:00.000Z" }),
      );

      const failedLatest = `acme-confluence:failed-${randomUUID()}`;
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: failedLatest, success: true, attemptedAt: "2026-08-19T00:00:00.000Z" }),
      );
      await store.recordAttempt(
        fixtureAttempt({ tenantId, sourceId: failedLatest, success: false, error: "boom again", attemptedAt: "2026-08-20T00:00:00.000Z" }),
      );

      const recovered = `acme-confluence:recovered-${randomUUID()}`;
      await store.recordAttempt(fixtureAttempt({ tenantId, sourceId: recovered, success: true, attemptedAt: "2026-08-20T00:00:00.000Z" }));

      const page = await store.listByTenant(tenantId, SOURCE, { limit: 10, filter: { needsAttentionOnly: true } });

      expect(page.rows.map((r) => r.sourceId).sort()).toEqual([failedLatest, neverAttempted].sort());
    });
  });

  describe("PgDocumentStatusStore — failure-only tracking (spec-connector-health.md diagnostic amendment)", () => {
    const pool = new Pool(PG_CONNECTION);
    const store = new PgDocumentStatusStore({ default: pool as unknown as TenantPoolMap["default"] }, fakeTenantResolver({ ok: true, dbTarget: null }));

    afterAll(async () => {
      await pool.end();
    });

    it("recordSuccessIfFailing clears an existing failure and never inserts a row for an untracked document", async () => {
      const tenantId = randomUUID();
      const failing = `inst-a:${randomUUID()}`;
      await store.recordAttempt(fixtureAttempt({ tenantId, source: "github", sourceId: failing, success: false, error: "boom" }));

      await store.recordSuccessIfFailing({ tenantId, source: "github", sourceId: failing, attemptedAt: "2026-08-22T00:00:00.000Z" });
      await store.recordSuccessIfFailing({ tenantId, source: "github", sourceId: "inst-a:untracked", attemptedAt: "2026-08-22T00:00:00.000Z" });

      const page = await store.listByTenant(tenantId, "github", { limit: 10 });
      expect(page.rows).toEqual([expect.objectContaining({ sourceId: failing, lastError: null, lastSuccessAt: "2026-08-22T00:00:00.000000Z" })]);
    });

    it("listFailingByContainer returns this instance+container's failing documents newest first, with a total beyond the limit", async () => {
      const tenantId = randomUUID();
      const attempt = (sourceId: string, containerKey: string, at: string, success = false) =>
        store.recordAttempt(fixtureAttempt({ tenantId, source: "github", sourceId, containerKey, attemptedAt: at, success, error: success ? null : "boom" }));
      await attempt("inst-a:1", "repo", "2026-08-20T00:00:01.000Z");
      await attempt("inst-a:2", "repo", "2026-08-20T00:00:02.000Z");
      await attempt("inst-a:3", "repo", "2026-08-20T00:00:03.000Z");
      await attempt("inst-a:ok", "repo", "2026-08-20T00:00:04.000Z", true);
      await attempt("inst-a:elsewhere", "other-repo", "2026-08-20T00:00:05.000Z");
      await attempt("inst-b:1", "repo", "2026-08-20T00:00:06.000Z");

      const result = await store.listFailingByContainer(tenantId, "inst-a", "repo", 2);

      expect(result.total).toBe(3);
      expect(result.rows.map((r) => r.sourceId)).toEqual(["inst-a:3", "inst-a:2"]);
    });

    it("listFailingByContainer never returns another tenant's failing documents", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      await store.recordAttempt(fixtureAttempt({ tenantId: tenantB, source: "github", sourceId: "inst-a:1", containerKey: "repo", success: false, error: "boom" }));

      expect(await store.listFailingByContainer(tenantA, "inst-a", "repo", 10)).toEqual({ rows: [], total: 0 });
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO connector_document_status (tenant_id, source, source_id, container_key, space_key, title, last_attempted_at)
         VALUES ($1, 'confluence', 'rls-page-a', 'ARCH', 'ARCH', 'Tenant A page', now()),
                ($2, 'confluence', 'rls-page-b', 'ARCH', 'ARCH', 'Tenant B page', now());`,
        [tenantA, tenantB],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ title: string }>(
          "SELECT title FROM connector_document_status WHERE source_id = 'rls-page-a' OR source_id = 'rls-page-b';",
        );

        expect(rows).toEqual([{ title: "Tenant A page" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(
          setupClient.query(
            "SELECT title FROM connector_document_status WHERE source_id = 'rls-page-a' OR source_id = 'rls-page-b';",
          ),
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

        const { rows } = await setupClient.query<{ title: string }>(
          "SELECT title FROM connector_document_status WHERE source_id = 'rls-page-a' OR source_id = 'rls-page-b';",
        );

        expect(rows).toEqual([{ title: "Tenant B page" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
