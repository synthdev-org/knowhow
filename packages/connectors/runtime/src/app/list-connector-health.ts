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
import { classifyError, type ConnectorErrorClass } from "../domain/error-class.js";
import { sanitizeLastError } from "../domain/sanitize-last-error.js";
import type { SyncState, SyncStateStore } from "../domain/sync-state.js";

/** Plain DTO — one row per `(connectorInstance, containerKey)` a tenant
 *  owns. Omits `SyncState`'s remaining backoff plumbing
 *  (`consecutiveReschedules`, `consecutiveErrorRuns`); `nextAttemptAt` and the
 *  diagnostic fields below are exposed since the diagnostic amendment of
 *  docs/specs/spec-connector-health.md. */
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
  /** ISO. When the runtime will retry on its own; `null` when quarantined or nothing is scheduled. */
  readonly nextAttemptAt: string | null;
  readonly lastRunDocumentsDelivered: number;
  readonly lastRunDocumentsFailed: number;
  /** `null` with no `lastError`. `'failed'`: the run itself ended on an error. `'completed_with_errors'`:
   *  the run finished and only individual documents failed. `status` is unchanged by this. */
  readonly lastRunOutcome: "failed" | "completed_with_errors" | null;
  /** Server-side classification of the raw `lastError`; `null` with no `lastError`. */
  readonly errorClass: ConnectorErrorClass | null;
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
    nextAttemptAt: state.nextAttemptAt,
    lastRunDocumentsDelivered: state.lastRunDocumentsDelivered,
    lastRunDocumentsFailed: state.lastRunDocumentsFailed,
    lastRunOutcome: state.lastError === null ? null : state.lastErrorOrigin === "documents" ? "completed_with_errors" : "failed",
    errorClass: classifyError(state.lastError),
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
