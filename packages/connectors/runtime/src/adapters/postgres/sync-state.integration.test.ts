// The "sync-state integration test" (docs/plans/plan-phase-3.md "Testing
// requirements" — "Sync-state Postgres adapter ... against a real Postgres,
// including the RLS cross-tenant case"). Real dependency only (rule-testing
// rule 7) — connects to the actual compose Postgres container and applies
// connectors/runtime's OWN real migration file verbatim (readFileSync, not a
// hand-copied duplicate), same convention as
// packages/indexing/src/adapters/postgres/postgres-adapters.integration.test.ts
// and packages/llm-usage/src/adapters/postgres/llm-usage.integration.test.ts.
//
// Proves:
//   1. The migration applies; `connector_sync_state` has FORCE ROW LEVEL
//      SECURITY.
//   2. `PgSyncStateStore.upsert` behaves as a real ON CONFLICT upsert on
//      (tenant_id, connector_instance, container_key); `get` returns null
//      (not an error) for a container that has never synced; `listByInstance`
//      returns every row for one instance.
//   3. MANDATORY cross-tenant RLS case (tenancy's Phase-1 template, reused
//      verbatim): a missing `SET LOCAL` fails closed — never another
//      tenant's rows; `SET LOCAL` (not a bare `SET`) does not leak across a
//      reused pooled connection.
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

import { ListConnectorHealth } from "../../app/list-connector-health.js";
import type { SyncStateWrite } from "../../domain/sync-state.js";
import { PgSyncStateStore } from "./pg-sync-state-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// Every migration this table has accumulated, applied in order — not just
// 0001. PgSyncStateStore's row mapping (next_attempt_at, consecutive_reschedules,
// consecutive_error_runs) depends on 0002/0003/0004 having actually run
// against this suite's real Postgres.
const MIGRATION_PATHS = [
  "migrations/0001_create_connector_sync_state.sql",
  "migrations/0002_add_next_attempt_at.sql",
  "migrations/0003_add_consecutive_reschedules.sql",
  "migrations/0004_add_consecutive_error_runs.sql",
  "migrations/0010_connector_sync_state_run_counts.sql",
].map((relativePath) => path.join(CURRENT_DIR, relativePath));

const ROLE = "connector_sync_state_rls_test_role";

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

function fixtureWrite(overrides: Partial<SyncStateWrite> & { tenantId: string }): SyncStateWrite {
  return {
    connectorInstance: "acme-confluence",
    containerKey: "ARCH",
    cursor: null,
    lastIncrementalAt: null,
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    consecutiveReschedules: 0,
    consecutiveErrorRuns: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastErrorOrigin: null,
    ...overrides,
  };
}

describe("connectors/runtime adapters/postgres — real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // connectors/runtime owns exactly this one table (architecture rule 11)
    // — drop only its own table for idempotency across repeated local runs.
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");

    // The exact production artifacts — read and applied verbatim, in order.
    for (const migrationPath of MIGRATION_PATHS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Disposable, NOLOGIN role for the RLS-enforcement section below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as tenancy's/llm-usage's/indexing's own suites.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE ON connector_sync_state TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates connector_sync_state with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'connector_sync_state';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgSyncStateStore — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const store = new PgSyncStateStore(pools, tenantResolver);

    const tenantID = randomUUID();

    afterAll(async () => {
      await pool.end();
    });

    it("get returns null (not an error) for a container that has never synced", async () => {
      const state = await store.get(tenantID, "acme-confluence", `never-synced-${randomUUID()}`);
      expect(state).toBeNull();
    });

    it("upsert inserts a first row, and a second upsert on the same key updates it in place", async () => {
      const containerKey = `ARCH-${randomUUID()}`;

      await store.upsert(
        fixtureWrite({ tenantId: tenantID, containerKey, cursor: null, consecutiveFailures: 0 }),
      );

      const firstRead = await store.get(tenantID, "acme-confluence", containerKey);
      expect(firstRead?.cursor).toBeNull();
      expect(firstRead?.consecutiveFailures).toBe(0);

      await store.upsert(
        fixtureWrite({
          tenantId: tenantID,
          containerKey,
          cursor: "cursor-after-first-sync",
          lastIncrementalAt: "2026-07-01T00:00:00.000Z",
          consecutiveFailures: 1,
          lastError: "transient blip",
        }),
      );

      const secondRead = await store.get(tenantID, "acme-confluence", containerKey);
      expect(secondRead?.cursor).toBe("cursor-after-first-sync");
      expect(secondRead?.consecutiveFailures).toBe(1);
      expect(secondRead?.lastError).toBe("transient blip");
      // Exactly one row exists for this key — the second upsert updated the
      // same row rather than inserting a duplicate.
      const { rows } = await setupClient.query(
        "SELECT count(*)::int AS n FROM connector_sync_state WHERE tenant_id = $1 AND container_key = $2;",
        [tenantID, containerKey],
      );
      expect(rows[0]).toEqual({ n: 1 });
    });

    it("round-trips nextAttemptAt through a real upsert/get — a set value, then clearing it back to null", async () => {
      const containerKey = `BACKOFF-${randomUUID()}`;

      await store.upsert(
        fixtureWrite({
          tenantId: tenantID,
          containerKey,
          nextAttemptAt: "2026-07-01T00:10:00.000Z",
          consecutiveFailures: 1,
        }),
      );

      const withBackoff = await store.get(tenantID, "acme-confluence", containerKey);
      expect(withBackoff?.nextAttemptAt).toBe("2026-07-01T00:10:00.000Z");

      // A successful sync clears it back to null — not merely left unset.
      await store.upsert(
        fixtureWrite({ tenantId: tenantID, containerKey, nextAttemptAt: null, consecutiveFailures: 0 }),
      );

      const afterSuccess = await store.get(tenantID, "acme-confluence", containerKey);
      expect(afterSuccess?.nextAttemptAt).toBeNull();
    });

    it("round-trips consecutiveReschedules independently of consecutiveFailures through a real upsert/get", async () => {
      const containerKey = `RESCHEDULES-${randomUUID()}`;

      await store.upsert(
        fixtureWrite({
          tenantId: tenantID,
          containerKey,
          consecutiveFailures: 0,
          consecutiveReschedules: 3,
        }),
      );

      const state = await store.get(tenantID, "acme-confluence", containerKey);
      expect(state?.consecutiveFailures).toBe(0);
      expect(state?.consecutiveReschedules).toBe(3);
    });

    it("round-trips the last-run document counts and error origin, defaulting to 0/0/null", async () => {
      const containerKey = `RUN-COUNTS-${randomUUID()}`;
      await store.upsert(fixtureWrite({ tenantId: tenantID, containerKey }));
      expect(await store.get(tenantID, "acme-confluence", containerKey)).toMatchObject({
        lastRunDocumentsDelivered: 0,
        lastRunDocumentsFailed: 0,
        lastErrorOrigin: null,
      });

      await store.upsert(fixtureWrite({ tenantId: tenantID, containerKey, lastRunDocumentsDelivered: 412, lastRunDocumentsFailed: 3, lastErrorOrigin: "documents" }));
      expect(await store.get(tenantID, "acme-confluence", containerKey)).toMatchObject({
        lastRunDocumentsDelivered: 412,
        lastRunDocumentsFailed: 3,
        lastErrorOrigin: "documents",
      });
    });

    it("listByInstance returns every configured container's row for that instance", async () => {
      const instance = `instance-${randomUUID()}`;
      await store.upsert(fixtureWrite({ tenantId: tenantID, connectorInstance: instance, containerKey: "A" }));
      await store.upsert(fixtureWrite({ tenantId: tenantID, connectorInstance: instance, containerKey: "B" }));

      const states = await store.listByInstance(tenantID, instance);

      expect(states.map((s) => s.containerKey).sort()).toEqual(["A", "B"]);
    });

    it("isolates two tenants' rows through the real store — get and listByInstance for one tenant never surface the other's rows", async () => {
      // Exercises withTenantScopedConnection's actual SET_LOCAL_TENANT_ID_SQL
      // call through PgSyncStateStore itself (not hand-run raw SQL, unlike
      // the "cross-tenant RLS case" block below) — proving the adapter's own
      // code path, not just Postgres's RLS policy in isolation, keeps two
      // tenants' data apart.
      const instance = `shared-instance-${randomUUID()}`;
      const sharedContainerKey = "SAME-KEY-ACROSS-TENANTS";
      const otherTenantID = randomUUID();

      await store.upsert(
        fixtureWrite({
          tenantId: tenantID,
          connectorInstance: instance,
          containerKey: sharedContainerKey,
          cursor: "tenant-a-cursor",
        }),
      );
      await store.upsert(
        fixtureWrite({
          tenantId: otherTenantID,
          connectorInstance: instance,
          containerKey: sharedContainerKey,
          cursor: "tenant-b-cursor",
        }),
      );

      const tenantAState = await store.get(tenantID, instance, sharedContainerKey);
      const tenantBState = await store.get(otherTenantID, instance, sharedContainerKey);
      expect(tenantAState?.cursor).toBe("tenant-a-cursor");
      expect(tenantBState?.cursor).toBe("tenant-b-cursor");

      const tenantAList = await store.listByInstance(tenantID, instance);
      const tenantBList = await store.listByInstance(otherTenantID, instance);
      expect(tenantAList.map((s) => s.cursor)).toEqual(["tenant-a-cursor"]);
      expect(tenantBList.map((s) => s.cursor)).toEqual(["tenant-b-cursor"]);
    });

    // docs/specs/spec-connector-health.md Decision 1/plan-deliver-connector-
    // health.md WP2 — listByTenant's own RLS-scoping proof, same
    // adapter-honors-its-port shape as listByInstance's own coverage above.
    it("listByTenant returns every row across EVERY connector instance for that tenant, sorted by (instance, containerKey)", async () => {
      const tenant = randomUUID();
      await store.upsert(fixtureWrite({ tenantId: tenant, connectorInstance: "acme-slack", containerKey: "eng" }));
      await store.upsert(fixtureWrite({ tenantId: tenant, connectorInstance: "acme-confluence", containerKey: "ARCH" }));
      await store.upsert(fixtureWrite({ tenantId: tenant, connectorInstance: "acme-confluence", containerKey: "ENG" }));

      const rows = await store.listByTenant(tenant);

      expect(rows.map((r) => [r.connectorInstance, r.containerKey])).toEqual([
        ["acme-confluence", "ARCH"],
        ["acme-confluence", "ENG"],
        ["acme-slack", "eng"],
      ]);
    });

    it("listByTenant never surfaces another tenant's rows, even with an identical connector instance/container key", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const instance = `shared-listbytenant-${randomUUID()}`;
      await store.upsert(
        fixtureWrite({ tenantId: tenantA, connectorInstance: instance, containerKey: "SAME", cursor: "a-cursor" }),
      );
      await store.upsert(
        fixtureWrite({ tenantId: tenantB, connectorInstance: instance, containerKey: "SAME", cursor: "b-cursor" }),
      );

      const tenantARows = await store.listByTenant(tenantA);
      const tenantBRows = await store.listByTenant(tenantB);

      expect(tenantARows.filter((r) => r.connectorInstance === instance).map((r) => r.cursor)).toEqual(["a-cursor"]);
      expect(tenantBRows.filter((r) => r.connectorInstance === instance).map((r) => r.cursor)).toEqual(["b-cursor"]);
    });

    it("delete removes only the named container's row, is idempotent, and never touches another tenant's identical key", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const instance = `forget-${randomUUID()}`;
      for (const [tenantId, containerKey] of [[tenantA, "keep"], [tenantA, "gone"], [tenantB, "gone"]] as const) {
        await store.upsert(fixtureWrite({ tenantId, connectorInstance: instance, containerKey }));
      }

      await store.delete(tenantA, instance, "gone");
      await store.delete(tenantA, instance, "gone");

      expect((await store.listByInstance(tenantA, instance)).map((r) => r.containerKey)).toEqual(["keep"]);
      expect((await store.listByInstance(tenantB, instance)).map((r) => r.containerKey)).toEqual(["gone"]);
    });

    it("listByTenant returns an empty array (not an error) for a tenant with no rows at all", async () => {
      const rows = await store.listByTenant(randomUUID());
      expect(rows).toEqual([]);
    });

    // docs/specs/spec-connector-health.md Decision 3's sanitization
    // requirement, proven through the REAL adapter (not only the pure
    // sanitizeLastError function in isolation, per plan-deliver-connector-
    // health.md WP2's Integration scenario).
    it("ListConnectorHealth redacts a secret-shaped last_error read back from a real Postgres row, leaving the raw column untouched", async () => {
      const tenant = randomUUID();
      const containerKey = `SECRET-${randomUUID()}`;
      const rawLastError = "GET https://api.example.com/rest?token=super-secret-value failed with 401";

      await store.upsert(
        fixtureWrite({ tenantId: tenant, containerKey, lastError: rawLastError, consecutiveFailures: 1 }),
      );

      const listConnectorHealth = new ListConnectorHealth({ syncStateStore: store });
      const [summary] = await listConnectorHealth.execute(tenant);

      expect(summary?.lastError).not.toContain("super-secret-value");

      // The raw column in the database is untouched — sanitization happens
      // only at the read boundary, never persisted back over the row.
      const rawRow = await store.get(tenant, "acme-confluence", containerKey);
      expect(rawRow?.lastError).toBe(rawLastError);
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO connector_sync_state (tenant_id, connector_instance, container_key, cursor)
         VALUES ($1, 'rls-instance', 'rls-container-a', 'tenant a cursor'),
                ($2, 'rls-instance', 'rls-container-b', 'tenant b cursor');`,
        [tenantA, tenantB],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ cursor: string }>(
          "SELECT cursor FROM connector_sync_state WHERE connector_instance = 'rls-instance';",
        );

        expect(rows).toEqual([{ cursor: "tenant a cursor" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      // Same physical connection as the previous test — the reused-pooled-
      // connection hazard: a transaction that forgets to scope itself must
      // not inherit the prior transaction's tenant and must not see anyone's
      // rows.
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(
          setupClient.query(
            "SELECT cursor FROM connector_sync_state WHERE connector_instance = 'rls-instance';",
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

        const { rows } = await setupClient.query<{ cursor: string }>(
          "SELECT cursor FROM connector_sync_state WHERE connector_instance = 'rls-instance';",
        );

        expect(rows).toEqual([{ cursor: "tenant b cursor" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
