// Postgres-backed `WebhookContainerStore` implementation (architecture rule
// 3 — adapters implement domain-owned ports; naming convention: `domain`
// defines `WebhookContainerStore`, this adapter package provides
// `PgWebhookContainerStore`).
//
// Takes a single fixed `PgPool` (no `TenantResolver`/`TenantPoolMap`) —
// see `tenant-scoped.ts`'s own header comment for why `webhook_container` is
// pinned to the composition root's one default pool rather than
// `db_target`-routed.

import {
  DEFAULT_SIGNING_TOLERANCE_SECONDS,
  type WebhookContainer,
  type WebhookContainerFormat,
  type WebhookSensitivity,
  type WebhookTrustTier,
} from "../../domain/webhook-container.js";
import { ValidationError } from "../../domain/errors.js";
import type {
  CreateWebhookContainerRecord,
  RecordReconciliationCompletedInput,
  UpdateWebhookContainerRecord,
  WebhookContainerHealthFields,
  WebhookContainerHealthListRow,
  WebhookContainerStore,
} from "../../domain/webhook-container-store.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

interface WebhookContainerHealthDbRow {
  last_received_at: string | Date | null;
  last_delivered_at: string | Date | null;
  last_error: string | null;
  last_error_at: string | Date | null;
}

interface WebhookContainerDbRow {
  tenant_id: string;
  id: string;
  name: string;
  field_mapping: WebhookContainer["fieldMapping"];
  format: WebhookContainerFormat;
  scopes: string[];
  trust_tier: WebhookTrustTier;
  sensitivity: WebhookSensitivity;
  status: WebhookContainer["status"];
  // node-pg returns BYTEA columns as Buffer by default — no manual decoding
  // needed, mirrors how JSONB/array columns already need none above.
  signing_secret_ciphertext: Buffer | null;
  signing_header_name: string | null;
  signing_tolerance_seconds: number;
  full_sync_enabled: boolean;
  last_reconciliation_at: string | Date | null;
  last_reconciliation_deleted_count: number | null;
  last_reconciliation_error: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/** node-pg's Postgres error objects carry `code`/`constraint` but aren't
 *  typed as such by the `pg` package's own `Error` subclass — a minimal
 *  structural shape, checked defensively (plan-webhook-completion.md Phase
 *  4's `23514`/check_violation mapping). */
interface PgLikeError {
  readonly code?: string;
  readonly constraint?: string;
}

const CHECK_VIOLATION_CODE = "23514";
const FULL_SYNC_REQUIRES_SIGNING_CONSTRAINT = "full_sync_requires_signing";

function isCheckViolation(error: unknown): error is PgLikeError {
  return typeof error === "object" && error !== null && (error as PgLikeError).code === CHECK_VIOLATION_CODE;
}

/** Remaps a `23514` (check_violation) against `full_sync_requires_signing`
 *  to the domain's existing `ValidationError` shape (plan-webhook-
 *  completion.md Phase 4 Assumptions: "the actual source of truth, atomic
 *  regardless of how the app layer computes its write") — the rare race a
 *  concurrent update can still produce past the app-level pre-check. Any
 *  OTHER error (including a check_violation against a different constraint,
 *  e.g. `signing_tolerance_seconds > 0`) is rethrown unchanged; that one is
 *  already fully guarded by `validateWebhookContainerFields` and has no
 *  documented remapping of its own. */
function remapCheckViolation(error: unknown): never {
  if (isCheckViolation(error) && error.constraint === FULL_SYNC_REQUIRES_SIGNING_CONSTRAINT) {
    throw new ValidationError("fullSyncEnabled", "requires a signing secret to be configured");
  }
  throw error;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to
 *  ISO 8601 either way (mirrors `PgPushInboxStore`'s own `toIso` convention).
 *  node-pg's JSONB type parser already returns `field_mapping` as a plain
 *  parsed object and its array type parser already returns `scopes` as a
 *  plain string array — neither needs manual (de)serialization here beyond
 *  the `JSON.stringify` on the way IN for the JSONB column. */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

function toWebhookContainer(row: WebhookContainerDbRow): WebhookContainer {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    name: row.name,
    fieldMapping: row.field_mapping,
    format: row.format,
    scopes: row.scopes,
    trustTier: row.trust_tier,
    sensitivity: row.sensitivity,
    status: row.status,
    signingSecretCiphertext: row.signing_secret_ciphertext,
    signingHeaderName: row.signing_header_name,
    signingToleranceSeconds: row.signing_tolerance_seconds,
    fullSyncEnabled: row.full_sync_enabled,
    lastReconciliationAt: toIsoOrNull(row.last_reconciliation_at),
    lastReconciliationDeletedCount: row.last_reconciliation_deleted_count,
    lastReconciliationError: row.last_reconciliation_error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const WEBHOOK_CONTAINER_COLUMNS = `tenant_id, id, name, field_mapping, format, scopes,
         trust_tier, sensitivity, status, signing_secret_ciphertext,
         signing_header_name, signing_tolerance_seconds, full_sync_enabled,
         last_reconciliation_at, last_reconciliation_deleted_count,
         last_reconciliation_error, created_at, updated_at`;

const INSERT_WEBHOOK_CONTAINER_SQL = `
  INSERT INTO webhook_container (
    tenant_id, name, field_mapping, format, scopes, trust_tier, sensitivity,
    signing_secret_ciphertext, signing_header_name, signing_tolerance_seconds,
    full_sync_enabled
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  RETURNING ${WEBHOOK_CONTAINER_COLUMNS}
`;

const UPDATE_WEBHOOK_CONTAINER_SQL = `
  UPDATE webhook_container
  SET name = $3, field_mapping = $4, format = $5, scopes = $6, trust_tier = $7, sensitivity = $8,
      signing_secret_ciphertext = $9, signing_header_name = $10, signing_tolerance_seconds = $11,
      full_sync_enabled = $12,
      updated_at = now()
  WHERE tenant_id = $1 AND id = $2
  RETURNING ${WEBHOOK_CONTAINER_COLUMNS}
`;

const RECORD_RECONCILIATION_COMPLETED_SQL = `
  UPDATE webhook_container
  SET last_reconciliation_at = $3, last_reconciliation_deleted_count = $4, last_reconciliation_error = $5
  WHERE tenant_id = $1 AND id = $2
`;

const DISABLE_WEBHOOK_CONTAINER_SQL = `
  UPDATE webhook_container
  SET status = 'disabled', updated_at = now()
  WHERE tenant_id = $1 AND id = $2
  RETURNING id
`;

const FIND_WEBHOOK_CONTAINER_SQL = `
  SELECT ${WEBHOOK_CONTAINER_COLUMNS} FROM webhook_container WHERE tenant_id = $1 AND id = $2
`;

const LIST_WEBHOOK_CONTAINERS_SQL = `
  SELECT ${WEBHOOK_CONTAINER_COLUMNS} FROM webhook_container WHERE tenant_id = $1 ORDER BY created_at ASC
`;

const RECORD_RECEIVED_SQL = `
  UPDATE webhook_container SET last_received_at = $3 WHERE tenant_id = $1 AND id = $2
`;

const RECORD_DELIVERED_SQL = `
  UPDATE webhook_container SET last_delivered_at = $3 WHERE tenant_id = $1 AND id = $2
`;

const RECORD_DELIVERY_ERROR_SQL = `
  UPDATE webhook_container SET last_error = $3, last_error_at = $4 WHERE tenant_id = $1 AND id = $2
`;

const GET_HEALTH_FIELDS_SQL = `
  SELECT last_received_at, last_delivered_at, last_error, last_error_at
  FROM webhook_container WHERE tenant_id = $1 AND id = $2
`;

// Batched form of GET_HEALTH_FIELDS_SQL — one row per container a tenant
// owns, in ONE query (webhook-container-store.ts's listHealthByTenant doc
// comment), instead of one query per container.
const LIST_HEALTH_BY_TENANT_SQL = `
  SELECT id, name, last_received_at, last_delivered_at, last_error, last_error_at
  FROM webhook_container WHERE tenant_id = $1 ORDER BY created_at ASC
`;

export class PgWebhookContainerStore implements WebhookContainerStore {
  constructor(private readonly pool: PgPool) {}

  async insert(input: CreateWebhookContainerRecord): Promise<WebhookContainer> {
    return withTenantConnection(this.pool, input.tenantId, async (client) => {
      try {
        const { rows } = await client.query<WebhookContainerDbRow>(INSERT_WEBHOOK_CONTAINER_SQL, [
          input.tenantId,
          input.name,
          JSON.stringify(input.fieldMapping),
          input.format,
          input.scopes,
          input.trustTier,
          input.sensitivity,
          input.signingSecretCiphertext ?? null,
          input.signingHeaderName ?? null,
          input.signingToleranceSeconds ?? DEFAULT_SIGNING_TOLERANCE_SECONDS,
          input.fullSyncEnabled ?? false,
        ]);
        const inserted = rows[0];
        if (!inserted) {
          throw new Error("webhook_container insert returned no row");
        }
        return toWebhookContainer(inserted);
      } catch (error) {
        remapCheckViolation(error);
      }
    });
  }

  async update(input: UpdateWebhookContainerRecord): Promise<WebhookContainer | null> {
    return withTenantConnection(this.pool, input.tenantId, async (client) => {
      try {
        const { rows } = await client.query<WebhookContainerDbRow>(UPDATE_WEBHOOK_CONTAINER_SQL, [
          input.tenantId,
          input.id,
          input.name,
          JSON.stringify(input.fieldMapping),
          input.format,
          input.scopes,
          input.trustTier,
          input.sensitivity,
          input.signingSecretCiphertext ?? null,
          input.signingHeaderName ?? null,
          input.signingToleranceSeconds ?? DEFAULT_SIGNING_TOLERANCE_SECONDS,
          input.fullSyncEnabled ?? false,
        ]);
        const updated = rows[0];
        return updated ? toWebhookContainer(updated) : null;
      } catch (error) {
        remapCheckViolation(error);
      }
    });
  }

  async disable(tenantId: string, id: string): Promise<boolean> {
    return withTenantConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>(DISABLE_WEBHOOK_CONTAINER_SQL, [tenantId, id]);
      return rows.length > 0;
    });
  }

  async findById(tenantId: string, id: string): Promise<WebhookContainer | null> {
    return withTenantConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<WebhookContainerDbRow>(FIND_WEBHOOK_CONTAINER_SQL, [tenantId, id]);
      const found = rows[0];
      return found ? toWebhookContainer(found) : null;
    });
  }

  async listByTenant(tenantId: string): Promise<WebhookContainer[]> {
    return withTenantConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<WebhookContainerDbRow>(LIST_WEBHOOK_CONTAINERS_SQL, [tenantId]);
      return rows.map(toWebhookContainer);
    });
  }

  async recordReceived(tenantId: string, id: string, at: string): Promise<void> {
    await withTenantConnection(this.pool, tenantId, async (client) => {
      await client.query(RECORD_RECEIVED_SQL, [tenantId, id, at]);
    });
  }

  async recordDelivered(tenantId: string, id: string, at: string): Promise<void> {
    await withTenantConnection(this.pool, tenantId, async (client) => {
      await client.query(RECORD_DELIVERED_SQL, [tenantId, id, at]);
    });
  }

  async recordDeliveryError(tenantId: string, id: string, error: string, at: string): Promise<void> {
    await withTenantConnection(this.pool, tenantId, async (client) => {
      await client.query(RECORD_DELIVERY_ERROR_SQL, [tenantId, id, error, at]);
    });
  }

  async recordReconciliationCompleted(tenantId: string, id: string, input: RecordReconciliationCompletedInput): Promise<void> {
    await withTenantConnection(this.pool, tenantId, async (client) => {
      await client.query(RECORD_RECONCILIATION_COMPLETED_SQL, [tenantId, id, input.at, input.deletedCount, input.error]);
    });
  }

  async getHealthFields(tenantId: string, id: string): Promise<WebhookContainerHealthFields | null> {
    return withTenantConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<WebhookContainerHealthDbRow>(GET_HEALTH_FIELDS_SQL, [tenantId, id]);
      const found = rows[0];
      if (!found) {
        return null;
      }
      return {
        lastReceivedAt: toIsoOrNull(found.last_received_at),
        lastDeliveredAt: toIsoOrNull(found.last_delivered_at),
        lastError: found.last_error,
        lastErrorAt: toIsoOrNull(found.last_error_at),
      };
    });
  }

  async listHealthByTenant(tenantId: string): Promise<WebhookContainerHealthListRow[]> {
    return withTenantConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<WebhookContainerHealthDbRow & { id: string; name: string }>(
        LIST_HEALTH_BY_TENANT_SQL,
        [tenantId],
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        lastReceivedAt: toIsoOrNull(row.last_received_at),
        lastDeliveredAt: toIsoOrNull(row.last_delivered_at),
        lastError: row.last_error,
        lastErrorAt: toIsoOrNull(row.last_error_at),
      }));
    });
  }
}
