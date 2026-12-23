// Postgres-backed `SyncStateStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `SyncStateStore`, this adapter package provides `PgSyncStateStore`).
//
// Accepts the tenant pool map + `TenantResolver` as constructor dependencies
// (architecture rule 5) — this class never constructs its own DB
// connections, mirroring `PgUsageRecorder`'s (llm-usage/) and
// `PgDocumentStore`'s (indexing/) exact convention.
//
// `upsert` always receives the COMPLETE resulting row from the caller (see
// sync-state.ts's `SyncStateWrite` doc comment — "callers always pass the
// complete resulting state ... never a partial patch"), so this is a plain
// `INSERT ... ON CONFLICT DO UPDATE` on the primary key, not a partial patch
// merge.

import type { TenantResolver } from "@knowhow/tenancy";

import type { SyncState, SyncStateStore, SyncStateWrite } from "../../domain/sync-state.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

interface SyncStateRow {
  tenant_id: string;
  connector_instance: string;
  container_key: string;
  cursor: string | null;
  last_incremental_at: string | Date | null;
  last_sweep_at: string | Date | null;
  last_error: string | null;
  consecutive_failures: number;
  consecutive_reschedules: number;
  consecutive_error_runs: number;
  quarantined: boolean;
  next_attempt_at: string | Date | null;
  last_run_documents_delivered: number;
  last_run_documents_failed: number;
  last_error_origin: "run" | "documents" | null;
  updated_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way (mirrors identity/'s and indexing/'s own pg-api-key-lister.ts/pg-index-query.ts convention). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

function toSyncState(row: SyncStateRow): SyncState {
  return {
    tenantId: row.tenant_id,
    connectorInstance: row.connector_instance,
    containerKey: row.container_key,
    cursor: row.cursor,
    lastIncrementalAt: toIsoOrNull(row.last_incremental_at),
    lastSweepAt: toIsoOrNull(row.last_sweep_at),
    lastError: row.last_error,
    consecutiveFailures: row.consecutive_failures,
    consecutiveReschedules: row.consecutive_reschedules,
    consecutiveErrorRuns: row.consecutive_error_runs,
    quarantined: row.quarantined,
    nextAttemptAt: toIsoOrNull(row.next_attempt_at),
    lastRunDocumentsDelivered: row.last_run_documents_delivered,
    lastRunDocumentsFailed: row.last_run_documents_failed,
    lastErrorOrigin: row.last_error_origin,
    updatedAt: toIso(row.updated_at),
  };
}

const SYNC_STATE_COLUMNS = `tenant_id, connector_instance, container_key, cursor, last_incremental_at,
         last_sweep_at, last_error, consecutive_failures, consecutive_reschedules,
         consecutive_error_runs, quarantined, next_attempt_at, last_run_documents_delivered,
         last_run_documents_failed, last_error_origin, updated_at`;

const SELECT_SYNC_STATE_SQL = `
  SELECT ${SYNC_STATE_COLUMNS}
  FROM connector_sync_state
  WHERE tenant_id = $1 AND connector_instance = $2 AND container_key = $3
`;

const UPSERT_SYNC_STATE_SQL = `
  INSERT INTO connector_sync_state (
    tenant_id, connector_instance, container_key, cursor,
    last_incremental_at, last_sweep_at, last_error, consecutive_failures,
    consecutive_reschedules, consecutive_error_runs, quarantined, next_attempt_at,
    last_run_documents_delivered, last_run_documents_failed, last_error_origin, updated_at
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now())
  ON CONFLICT (tenant_id, connector_instance, container_key)
  DO UPDATE SET
    cursor                  = EXCLUDED.cursor,
    last_incremental_at     = EXCLUDED.last_incremental_at,
    last_sweep_at           = EXCLUDED.last_sweep_at,
    last_error              = EXCLUDED.last_error,
    consecutive_failures    = EXCLUDED.consecutive_failures,
    consecutive_reschedules = EXCLUDED.consecutive_reschedules,
    consecutive_error_runs  = EXCLUDED.consecutive_error_runs,
    quarantined             = EXCLUDED.quarantined,
    next_attempt_at         = EXCLUDED.next_attempt_at,
    last_run_documents_delivered = EXCLUDED.last_run_documents_delivered,
    last_run_documents_failed    = EXCLUDED.last_run_documents_failed,
    last_error_origin            = EXCLUDED.last_error_origin,
    updated_at              = now()
`;

const SELECT_SYNC_STATE_BY_INSTANCE_SQL = `
  SELECT ${SYNC_STATE_COLUMNS}
  FROM connector_sync_state
  WHERE tenant_id = $1 AND connector_instance = $2
  ORDER BY container_key
`;

const SELECT_SYNC_STATE_BY_TENANT_SQL = `
  SELECT ${SYNC_STATE_COLUMNS}
  FROM connector_sync_state
  WHERE tenant_id = $1
  ORDER BY connector_instance, container_key
`;

const DELETE_SYNC_STATE_SQL = `
  DELETE FROM connector_sync_state
  WHERE tenant_id = $1 AND connector_instance = $2 AND container_key = $3
`;

export class PgSyncStateStore implements SyncStateStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async get(tenantId: string, connectorInstance: string, containerKey: string): Promise<SyncState | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<SyncStateRow>(SELECT_SYNC_STATE_SQL, [
        tenantId,
        connectorInstance,
        containerKey,
      ]);

      return rows.length === 0 ? null : toSyncState(rows[0]!);
    });
  }

  async upsert(state: SyncStateWrite): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, state.tenantId, async (client) => {
      await client.query(UPSERT_SYNC_STATE_SQL, [
        state.tenantId,
        state.connectorInstance,
        state.containerKey,
        state.cursor,
        state.lastIncrementalAt,
        state.lastSweepAt,
        state.lastError,
        state.consecutiveFailures,
        state.consecutiveReschedules,
        state.consecutiveErrorRuns,
        state.quarantined,
        state.nextAttemptAt,
        state.lastRunDocumentsDelivered,
        state.lastRunDocumentsFailed,
        state.lastErrorOrigin,
      ]);
    });
  }

  async listByInstance(tenantId: string, connectorInstance: string): Promise<SyncState[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<SyncStateRow>(SELECT_SYNC_STATE_BY_INSTANCE_SQL, [
        tenantId,
        connectorInstance,
      ]);

      return rows.map(toSyncState);
    });
  }

  async delete(tenantId: string, connectorInstance: string, containerKey: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(DELETE_SYNC_STATE_SQL, [tenantId, connectorInstance, containerKey]);
    });
  }

  async listByTenant(tenantId: string): Promise<SyncState[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<SyncStateRow>(SELECT_SYNC_STATE_BY_TENANT_SQL, [tenantId]);

      return rows.map(toSyncState);
    });
  }
}
