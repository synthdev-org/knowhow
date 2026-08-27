// ListConnectorHealth — connectors/runtime/app's read use case exposing
// connector_sync_state to the admin surface (docs/specs/spec-connector-
// health.md Decision 1: "connectors/runtime/app gains
// ListConnectorHealth(tenantId): ConnectorHealthSummary[], reading
// connector_sync_state via the existing SyncStateStore, one row per
// (connector_instance, container_key)"). Follows the established pattern
// (`LicenseStatusProvider` in licensing/, `GetWebhookContainerHealth` in
// connectors/webhook/app) — the module that owns the table owns the use
// case.
//
// Maps each row through sanitizeLastError (Decision 3's read-boundary
// redaction) and deriveConnectorStatus (Decision 5's needs-attention/
// never-synced predicate) into a plain ConnectorHealthSummary DTO —
// architecture rule 10: only plain data crosses this port, never the raw
// SyncState/ORM-shaped row.

import { deriveConnectorStatus, type ConnectorHealthStatus } from "../domain/connector-health-status.js";
import { sanitizeLastError } from "../domain/sanitize-last-error.js";
import type { SyncState, SyncStateStore } from "../domain/sync-state.js";

/** Plain DTO — one row per `(connectorInstance, containerKey)` a tenant
 *  owns. Deliberately omits `SyncState`'s backoff-plumbing fields
 *  (`consecutiveReschedules`, `consecutiveErrorRuns`, `nextAttemptAt`) —
 *  internal retry-policy bookkeeping with no admin-facing meaning; only the
 *  fields the health screen (docs/specs/spec-connector-health.md Decision 6)
 *  actually renders cross this port. */
export interface ConnectorHealthSummary {
  readonly connectorInstance: string;
  readonly containerKey: string;
  readonly status: ConnectorHealthStatus;
  readonly cursor: string | null;
  readonly lastIncrementalAt: string | null;
  readonly lastSweepAt: string | null;
  /** Sanitized (Decision 3) — never the raw value from `connector_sync_state`. */
  readonly lastError: string | null;
  readonly consecutiveFailures: number;
  readonly quarantined: boolean;
  readonly updatedAt: string;
}

export interface ListConnectorHealthDeps {
  syncStateStore: Pick<SyncStateStore, "listByTenant">;
}

function toConnectorHealthSummary(state: SyncState): ConnectorHealthSummary {
  return {
    connectorInstance: state.connectorInstance,
    containerKey: state.containerKey,
    status: deriveConnectorStatus(state),
    cursor: state.cursor,
    lastIncrementalAt: state.lastIncrementalAt,
    lastSweepAt: state.lastSweepAt,
    lastError: sanitizeLastError(state.lastError),
    consecutiveFailures: state.consecutiveFailures,
    quarantined: state.quarantined,
    updatedAt: state.updatedAt,
  };
}

export class ListConnectorHealth {
  constructor(private readonly deps: ListConnectorHealthDeps) {}

  async execute(tenantId: string): Promise<ConnectorHealthSummary[]> {
    const rows = await this.deps.syncStateStore.listByTenant(tenantId);
    return rows.map(toConnectorHealthSummary);
  }
}
