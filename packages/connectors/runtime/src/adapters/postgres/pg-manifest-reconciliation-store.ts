// Postgres-backed `ManifestReconciliationStore` implementation (architecture
// rule 3 — adapters implement domain-owned ports; naming convention: `domain`
// defines `ManifestReconciliationStore`, this adapter package provides
// `PgManifestReconciliationStore`). Structural sibling of
// `PgPushInboxStore` — same constructor shape, same
// `withTenantScopedConnection` discipline, same one deliberate exception
// (`listPendingContainerRefs`).

import type { TenantResolver } from "@knowhow/tenancy";

import {
  MANIFEST_RECONCILIATION_CLAIM_LEASE_MS,
  MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
  type ManifestReconciliationEnqueueInput,
  type ManifestReconciliationRescheduleInput,
  type ManifestReconciliationRow,
  type ManifestReconciliationStore,
} from "../../domain/manifest-reconciliation-store.js";
import type { PendingContainerRef } from "../../domain/push-inbox-store.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

interface ManifestReconciliationDbRow {
  tenant_id: string;
  id: string;
  source: string;
  container_ref: string;
  live_source_ids: string[];
  attempts: number;
  next_attempt_at: string | Date;
  last_error: string | null;
  quarantined: boolean;
  received_at: string | Date;
  deleted_count: number;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to
 *  ISO 8601 either way (mirrors `PgPushInboxStore`'s own `toIso` convention). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toManifestReconciliationRow(row: ManifestReconciliationDbRow): ManifestReconciliationRow {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    source: row.source,
    containerRef: row.container_ref,
    liveSourceIds: row.live_source_ids,
    attempts: row.attempts,
    nextAttemptAt: toIso(row.next_attempt_at),
    lastError: row.last_error,
    quarantined: row.quarantined,
    receivedAt: toIso(row.received_at),
    deletedCount: row.deleted_count,
  };
}

const MANIFEST_RECONCILIATION_COLUMNS = `tenant_id, id, source, container_ref, live_source_ids, attempts,
         next_attempt_at, last_error, quarantined, received_at, deleted_count`;

// Upsert-on-enqueue (manifest-reconciliation-store.ts's own `enqueue` doc
// comment) — the one deliberate divergence from PushInboxStore's plain-insert
// `enqueue`: a second manifest for the same container supersedes any prior
// undelivered one, un-quarantining it and resetting attempts/next_attempt_at
// in the same statement.
const UPSERT_MANIFEST_RECONCILIATION_SQL = `
  INSERT INTO connector_manifest_reconciliation (tenant_id, source, container_ref, live_source_ids)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (tenant_id, container_ref) DO UPDATE SET
    live_source_ids = EXCLUDED.live_source_ids,
    received_at = EXCLUDED.received_at,
    attempts = 0,
    next_attempt_at = now(),
    quarantined = false,
    deleted_count = 0
`;

// Deliberately unscoped (no tenant_id predicate, no SET LOCAL) — see
// manifest-reconciliation-store.ts's listPendingContainerRefs doc comment for
// why this is the one sanctioned exception in this adapter, mirroring
// PgPushInboxStore's own equivalent method exactly.
const LIST_PENDING_CONTAINER_REFS_SQL = `
  SELECT DISTINCT tenant_id, container_ref FROM connector_manifest_reconciliation
`;

// Atomic claim (manifest-reconciliation-store.ts's claimDue doc comment) — an
// UPDATE, not a SELECT, mirroring CLAIM_DUE_PUSH_INBOX_SQL exactly, plus an
// explicit `AND NOT quarantined` guard (belt-and-suspenders alongside the
// next_attempt_at sentinel — see MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT's
// doc comment).
const CLAIM_DUE_MANIFEST_RECONCILIATION_SQL = `
  WITH claimed AS (
    UPDATE connector_manifest_reconciliation
    SET next_attempt_at = $4
    WHERE tenant_id = $1 AND container_ref = $2 AND next_attempt_at <= $3 AND NOT quarantined
    RETURNING ${MANIFEST_RECONCILIATION_COLUMNS}
  )
  SELECT ${MANIFEST_RECONCILIATION_COLUMNS} FROM claimed ORDER BY received_at ASC
`;

// NOTE: received_at is microsecond-precision in Postgres but round-trips to the
// caller as a millisecond ISO string (JS Date), so every received_at guard below
// compares against date_trunc('milliseconds', received_at); a bare `=` never
// matches a row whose now() stamp had sub-millisecond digits.
// GUARDED by received_at (manifest-reconciliation-store.ts's `reschedule`
// doc comment) — a no-op, not an error, if a concurrent `enqueue` has since
// superseded this row (its received_at will no longer match $7).
const RESCHEDULE_MANIFEST_RECONCILIATION_SQL = `
  UPDATE connector_manifest_reconciliation
  SET attempts = $3, next_attempt_at = $4, last_error = $5, deleted_count = $6
  WHERE tenant_id = $1 AND id = $2 AND date_trunc('milliseconds', received_at) = $7::timestamptz
`;

// GUARDED by received_at (manifest-reconciliation-store.ts's `delete` doc
// comment) — the fix for the manifest-supersede-mid-drain data-loss bug: a
// stale drain's terminal delete must never remove a row that a concurrent
// `enqueue` has since superseded (received_at changed under it).
const DELETE_MANIFEST_RECONCILIATION_SQL = `
  DELETE FROM connector_manifest_reconciliation WHERE tenant_id = $1 AND id = $2 AND date_trunc('milliseconds', received_at) = $3::timestamptz
`;

// Same DELETE as DELETE_MANIFEST_RECONCILIATION_SQL (including the
// received_at guard) — a distinct SQL constant (rather than reusing the one
// above) so `delete`'s and `discard`'s call sites stay independently
// greppable/log-able, per manifest-reconciliation-store.ts's own doc comment
// on why they're separate methods despite the identical DB effect.
const DISCARD_MANIFEST_RECONCILIATION_SQL = `
  DELETE FROM connector_manifest_reconciliation WHERE tenant_id = $1 AND id = $2 AND date_trunc('milliseconds', received_at) = $3::timestamptz
`;

// GUARDED by received_at (manifest-reconciliation-store.ts's `quarantine`
// doc comment) — same supersede-race reasoning as the DELETE statements
// above.
const QUARANTINE_MANIFEST_RECONCILIATION_SQL = `
  UPDATE connector_manifest_reconciliation
  SET quarantined = true, next_attempt_at = $3, last_error = $4
  WHERE tenant_id = $1 AND id = $2 AND date_trunc('milliseconds', received_at) = $5::timestamptz
`;

const COUNT_QUARANTINED_SQL = `
  SELECT count(*)::int AS count FROM connector_manifest_reconciliation
  WHERE tenant_id = $1 AND container_ref = $2 AND quarantined
`;

export class PgManifestReconciliationStore implements ManifestReconciliationStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async enqueue(input: ManifestReconciliationEnqueueInput): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      await client.query(UPSERT_MANIFEST_RECONCILIATION_SQL, [
        input.tenantId,
        input.source,
        input.containerRef,
        JSON.stringify(input.liveSourceIds),
      ]);
    });
  }

  async listPendingContainerRefs(): Promise<PendingContainerRef[]> {
    const pool = this.pools.default;
    if (!pool) {
      throw new Error('no connection pool registered for db_target "default"');
    }

    const client = await pool.connect();
    try {
      const { rows } = await client.query<{ tenant_id: string; container_ref: string }>(
        LIST_PENDING_CONTAINER_REFS_SQL,
      );
      return rows.map((row) => ({ tenantId: row.tenant_id, containerRef: row.container_ref }));
    } finally {
      client.release();
    }
  }

  async claimDue(tenantId: string, containerRef: string, asOf: Date): Promise<ManifestReconciliationRow[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const leaseUntil = new Date(asOf.getTime() + MANIFEST_RECONCILIATION_CLAIM_LEASE_MS);
      const { rows } = await client.query<ManifestReconciliationDbRow>(CLAIM_DUE_MANIFEST_RECONCILIATION_SQL, [
        tenantId,
        containerRef,
        asOf.toISOString(),
        leaseUntil.toISOString(),
      ]);

      return rows.map(toManifestReconciliationRow);
    });
  }

  async reschedule(input: ManifestReconciliationRescheduleInput): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      await client.query(RESCHEDULE_MANIFEST_RECONCILIATION_SQL, [
        input.tenantId,
        input.id,
        input.attempts,
        input.nextAttemptAt,
        input.lastError,
        input.deletedCount,
        input.receivedAt,
      ]);
    });
  }

  async delete(tenantId: string, id: string, receivedAt: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(DELETE_MANIFEST_RECONCILIATION_SQL, [tenantId, id, receivedAt]);
    });
  }

  async discard(tenantId: string, id: string, receivedAt: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(DISCARD_MANIFEST_RECONCILIATION_SQL, [tenantId, id, receivedAt]);
    });
  }

  async quarantine(tenantId: string, id: string, lastError: string | null, receivedAt: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(QUARANTINE_MANIFEST_RECONCILIATION_SQL, [
        tenantId,
        id,
        MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT,
        lastError,
        receivedAt,
      ]);
    });
  }

  async countQuarantined(tenantId: string, containerRef: string): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ count: number }>(COUNT_QUARANTINED_SQL, [tenantId, containerRef]);
      return rows[0]?.count ?? 0;
    });
  }
}
