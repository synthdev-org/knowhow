// The "manifest-reconciliation store integration test" (docs/plans/plan-
// webhook-completion.md Phase 3). Mirrors push-inbox.integration.test.ts's
// own structure/conventions closely — kept as its OWN file for the same
// reason that file is separate from sync-state.integration.test.ts (each
// file scopes to exactly one table). Real dependency only (rule-testing
// rule 7) — connects to the actual compose Postgres container and applies
// this module's OWN real migration file verbatim (readFileSync, not a
// hand-copied duplicate).
//
// Proves:
//   1. The migration applies; `connector_manifest_reconciliation` has FORCE
//      ROW LEVEL SECURITY (the same DDL manifest-reconciliation-rls-ddl.test.ts
//      already proves byte-for-byte against tenancy/'s canonical helper —
//      this is the real-Postgres half of that same guarantee).
//   2. `PgManifestReconciliationStore.enqueue` is a genuine UPSERT: a second
//      enqueue for the same (tenant, containerRef) replaces the row in
//      place (`ON CONFLICT` actually fires) rather than adding a second row.
//   3. `claimDue`'s per-pair 30-minute lease semantics (distinct from
//      push-inbox's 5-minute one).
//   4. `listPendingContainerRefs` — the deliberately-unscoped method — sees
//      rows across tenants when run through a superuser connection.
//   5. MANDATORY cross-tenant RLS case (tenancy's Phase-1 template, reused
//      verbatim) on every scoped method.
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

import { MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT } from "../../domain/manifest-reconciliation-store.js";
import { PgManifestReconciliationStore } from "./pg-manifest-reconciliation-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// Every migration this table has accumulated, applied in order — not just
// 0006. PgManifestReconciliationStore's row mapping (deletedCount) depends
// on 0007 having actually run against this suite's real Postgres.
const MIGRATION_PATHS = [
  "migrations/0006_create_connector_manifest_reconciliation.sql",
  "migrations/0007_manifest_reconciliation_deleted_count.sql",
].map((relativePath) => path.join(CURRENT_DIR, relativePath));

const ROLE = "connector_manifest_reconciliation_rls_test_role";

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

// Same reasoning as push-inbox.integration.test.ts's own DEFINITELY_DUE —
// avoids comparing the test process's wall clock against the DB server's,
// which can drift enough to make a freshly-inserted row spuriously appear
// "not yet due" (rule-testing rule 6/5).
const DEFINITELY_DUE = new Date("2099-01-01T00:00:00.000Z");

describe("connectors/runtime adapters/postgres — connector_manifest_reconciliation, real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // connectors/runtime owns exactly this table (architecture rule 11) —
    // drop only its own table for idempotency across repeated local runs.
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    for (const migrationPath of MIGRATION_PATHS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON connector_manifest_reconciliation TO ${ROLE};`,
    );
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates connector_manifest_reconciliation with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'connector_manifest_reconciliation';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });

    it("enforces UNIQUE (tenant_id, container_ref)", async () => {
      const { rows } = await setupClient.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE tablename = 'connector_manifest_reconciliation';`,
      );
      const hasUniqueTenantContainer = rows.some(
        (row) => row.indexdef.includes("UNIQUE") && row.indexdef.includes("(tenant_id, container_ref)"),
      );
      expect(hasUniqueTenantContainer).toBe(true);
    });
  });

  describe("PgManifestReconciliationStore — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const store = new PgManifestReconciliationStore(pools, tenantResolver);

    const tenantID = randomUUID();

    afterAll(async () => {
      await pool.end();
    });

    it("enqueue inserts a durable row; claimDue returns it once due", async () => {
      const containerRef = `container-${randomUUID()}`;

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["a", "b"] });

      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(due).toHaveLength(1);
      expect(due[0]?.liveSourceIds).toEqual(["a", "b"]);
      expect(due[0]?.attempts).toBe(0);
      expect(due[0]?.quarantined).toBe(false);
    });

    it("enqueue is a genuine UPSERT — a second call for the same (tenant, containerRef) replaces the row in place, never adding a second row", async () => {
      const containerRef = `container-${randomUUID()}`;

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["first"] });
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["second", "third"] });

      const { rows: countRows } = await setupClient.query<{ count: string }>(
        `SELECT count(*) FROM connector_manifest_reconciliation WHERE tenant_id = $1 AND container_ref = $2;`,
        [tenantID, containerRef],
      );
      expect(countRows[0]?.count).toBe("1");

      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(due).toHaveLength(1);
      expect(due[0]?.liveSourceIds).toEqual(["second", "third"]);
    });

    it("enqueue un-quarantines a previously-quarantined row for the same container", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["stale"] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      await store.quarantine(tenantID, row!.id, null, row!.receivedAt);
      expect(await store.countQuarantined(tenantID, containerRef)).toBe(1);

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["fresh"] });

      expect(await store.countQuarantined(tenantID, containerRef)).toBe(0);
      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(due).toHaveLength(1);
      expect(due[0]?.liveSourceIds).toEqual(["fresh"]);
      expect(due[0]?.attempts).toBe(0);
    });

    it("claimDue excludes a row whose nextAttemptAt is still in the future", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });

      const due = await store.claimDue(tenantID, containerRef, new Date("2000-01-01T00:00:00.000Z"));
      expect(due).toHaveLength(0);
    });

    it("claimDue leases the row for MANIFEST_RECONCILIATION_CLAIM_LEASE_MS (30 minutes) — distinct from push-inbox's 5-minute lease", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });

      // `enqueue` stamps next_attempt_at with the DB's real `now()`, so
      // `asOf` must be safely in the future (mirroring DEFINITELY_DUE
      // elsewhere in this file) for the row to be due at all — a fixed past
      // timestamp would never match `next_attempt_at <= asOf`.
      const asOf = DEFINITELY_DUE;
      const [claimed] = await store.claimDue(tenantID, containerRef, asOf);
      expect(claimed?.nextAttemptAt).toBe(new Date(asOf.getTime() + 30 * 60 * 1000).toISOString());

      // Not re-claimable immediately after — still leased.
      const reclaim = await store.claimDue(tenantID, containerRef, new Date(asOf.getTime() + 1000));
      expect(reclaim).toHaveLength(0);
    });

    it("reschedule persists a full replacement of attempts/nextAttemptAt/lastError/deletedCount, and the row survives (not deleted)", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      await store.reschedule({
        tenantId: tenantID,
        id: row!.id,
        attempts: 3,
        nextAttemptAt: "2099-01-01T00:00:00.000Z",
        lastError: "transient blip",
        deletedCount: 2,
        receivedAt: row!.receivedAt,
      });

      const dueNow = await store.claimDue(tenantID, containerRef, new Date());
      expect(dueNow).toHaveLength(0);

      const dueInFuture = await store.claimDue(tenantID, containerRef, new Date("2100-01-01T00:00:00.000Z"));
      expect(dueInFuture).toHaveLength(1);
      expect(dueInFuture[0]?.attempts).toBe(3);
      expect(dueInFuture[0]?.lastError).toBe("transient blip");
      expect(dueInFuture[0]?.deletedCount).toBe(2);
    });

    it("enqueue starts deletedCount at 0; reschedule accumulates it across retries; a fresh enqueue resets it back to 0", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [firstClaim] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(firstClaim?.deletedCount).toBe(0);

      await store.reschedule({
        tenantId: tenantID,
        id: firstClaim!.id,
        attempts: 1,
        nextAttemptAt: DEFINITELY_DUE.toISOString(),
        lastError: "transient blip",
        deletedCount: 1,
        receivedAt: firstClaim!.receivedAt,
      });
      const [reclaimed] = await store.claimDue(tenantID, containerRef, new Date(DEFINITELY_DUE.getTime() + 1));
      expect(reclaimed?.deletedCount).toBe(1); // carried forward from the reschedule, not reset to 0

      // A brand-new manifest declaration for the same container supersedes
      // the row (enqueue's own UPSERT semantics) and starts a fresh count.
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["fresh"] });
      const [afterFreshEnqueue] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(afterFreshEnqueue?.deletedCount).toBe(0);
    });

    it("delete removes the row — it is never returned by claimDue again", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      await store.delete(tenantID, row!.id, row!.receivedAt);

      expect(await store.claimDue(tenantID, containerRef, new Date())).toHaveLength(0);
    });

    it("delete is a no-op (never removes the row) when receivedAt no longer matches — the row was superseded by a fresh enqueue since it was claimed", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["stale"] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      // A fresh manifest lands for the same container while the stale
      // drain above is still "in flight" (it already has its own claimed
      // row snapshot with the OLD receivedAt).
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: ["fresh"] });

      await store.delete(tenantID, row!.id, row!.receivedAt);

      // The superseding row must survive — it was never diffed/processed.
      const stillDue = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(stillDue).toHaveLength(1);
      expect(stillDue[0]?.liveSourceIds).toEqual(["fresh"]);
    });

    it("discard removes the row, same as delete", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      await store.discard(tenantID, row!.id, row!.receivedAt);

      expect(await store.claimDue(tenantID, containerRef, new Date())).toHaveLength(0);
    });

    it("quarantine sets quarantined = true, pushes nextAttemptAt far out, and persists the triggering error — claimDue never returns it again", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      await store.quarantine(tenantID, row!.id, "delete failed: connection reset", row!.receivedAt);

      expect(await store.claimDue(tenantID, containerRef, new Date("9999-01-01T00:00:00.000Z"))).toHaveLength(0);
      expect(await store.countQuarantined(tenantID, containerRef)).toBe(1);

      const { rows: raw } = await setupClient.query<{ quarantined: boolean; next_attempt_at: Date; last_error: string | null }>(
        `SELECT quarantined, next_attempt_at, last_error FROM connector_manifest_reconciliation WHERE tenant_id = $1 AND id = $2;`,
        [tenantID, row!.id],
      );
      expect(raw[0]?.quarantined).toBe(true);
      expect(raw[0]?.next_attempt_at.toISOString()).toBe(MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT);
      expect(raw[0]?.last_error).toBe("delete failed: connection reset");
    });

    it("countQuarantined is scoped to the given (tenant, containerRef) — a quarantined row for a different container or tenant never counts", async () => {
      const containerRef = `container-${randomUUID()}`;
      const otherContainerRef = `container-${randomUUID()}`;
      const otherTenantID = randomUUID();

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      await store.quarantine(tenantID, row!.id, null, row!.receivedAt);

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef: otherContainerRef, liveSourceIds: [] });
      const [otherRow] = await store.claimDue(tenantID, otherContainerRef, DEFINITELY_DUE);
      await store.quarantine(tenantID, otherRow!.id, null, otherRow!.receivedAt);

      await store.enqueue({ tenantId: otherTenantID, source: "webhook", containerRef, liveSourceIds: [] });
      const [otherTenantRow] = await store.claimDue(otherTenantID, containerRef, DEFINITELY_DUE);
      await store.quarantine(otherTenantID, otherTenantRow!.id, null, otherTenantRow!.receivedAt);

      expect(await store.countQuarantined(tenantID, containerRef)).toBe(1);
    });

    it("listPendingContainerRefs sees rows across multiple tenants (deliberately unscoped)", async () => {
      const otherTenantID = randomUUID();
      const containerA = `container-a-${randomUUID()}`;
      const containerB = `container-b-${randomUUID()}`;

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef: containerA, liveSourceIds: [] });
      await store.enqueue({ tenantId: otherTenantID, source: "webhook", containerRef: containerB, liveSourceIds: [] });

      const pending = await store.listPendingContainerRefs();
      const pendingSet = new Set(pending.map((p) => `${p.tenantId}|${p.containerRef}`));

      expect(pendingSet.has(`${tenantID}|${containerA}`)).toBe(true);
      expect(pendingSet.has(`${otherTenantID}|${containerB}`)).toBe(true);
    });

    it("isolates two tenants' rows through the real store — claimDue for one tenant never surfaces the other's rows", async () => {
      const sharedContainerRef = `shared-${randomUUID()}`;
      const otherTenantID = randomUUID();

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef: sharedContainerRef, liveSourceIds: ["mine"] });
      await store.enqueue({ tenantId: otherTenantID, source: "webhook", containerRef: sharedContainerRef, liveSourceIds: ["theirs"] });

      const tenantARows = await store.claimDue(tenantID, sharedContainerRef, DEFINITELY_DUE);
      const tenantBRows = await store.claimDue(otherTenantID, sharedContainerRef, DEFINITELY_DUE);

      expect(tenantARows).toHaveLength(1);
      expect(tenantARows[0]?.liveSourceIds).toEqual(["mine"]);
      expect(tenantBRows).toHaveLength(1);
      expect(tenantBRows[0]?.liveSourceIds).toEqual(["theirs"]);
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO connector_manifest_reconciliation (tenant_id, source, container_ref, live_source_ids)
         VALUES ($1, 'webhook', 'rls-container', $3::jsonb),
                ($2, 'webhook', 'rls-container', $3::jsonb);`,
        [tenantA, tenantB, JSON.stringify(["x"])],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM connector_manifest_reconciliation WHERE container_ref = 'rls-container';",
        );

        expect(rows).toEqual([{ tenant_id: tenantA }]);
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
          setupClient.query("SELECT tenant_id FROM connector_manifest_reconciliation WHERE container_ref = 'rls-container';"),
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

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM connector_manifest_reconciliation WHERE container_ref = 'rls-container';",
        );

        expect(rows).toEqual([{ tenant_id: tenantB }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
