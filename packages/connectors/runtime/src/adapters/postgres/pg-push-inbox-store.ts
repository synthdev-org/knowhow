// Postgres-backed `PushInboxStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `PushInboxStore`, this adapter package provides `PgPushInboxStore`).
//
// Accepts the tenant pool map + `TenantResolver` as constructor dependencies
// (architecture rule 5) — this class never constructs its own DB
// connections, mirroring `PgSyncStateStore`'s exact convention. Every method
// except `listPendingContainerRefs` runs through this module's own
// `withTenantScopedConnection` helper (resolve-then-acquire + `SET LOCAL
// app.tenant_id`, same as `PgSyncStateStore`); `listPendingContainerRefs` is
// the one deliberate exception — see `push-inbox-store.ts`'s doc comment on
// that method for the full reasoning (it needs cross-tenant visibility by
// construction, and the RLS/role caveat that implies).

import type { TenantResolver } from "@knowhow/tenancy";

import type { SyncEvent } from "../../domain/spi.js";
import {
  CLAIM_LEASE_MS,
  PARKED_NEXT_ATTEMPT_AT,
  type PendingContainerRef,
  type PushInboxEnqueueInput,
  type PushInboxRescheduleInput,
  type PushInboxRow,
  type PushInboxStore,
  pushRowSourceId,
} from "../../domain/push-inbox-store.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

interface PushInboxDbRow {
  tenant_id: string;
  id: string;
  source: string;
  container_ref: string;
  event: SyncEvent;
  attempts: number;
  next_attempt_at: string | Date;
  last_error: string | null;
  received_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to
 *  ISO 8601 either way (mirrors PgSyncStateStore's own `toIso` convention).
 *  node-pg's JSONB type parser already returns `event` as a plain parsed
 *  object (not a string) — no manual `JSON.parse` needed, mirroring
 *  indexing/'s `pg-document-store.ts` convention for its own jsonb columns. */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toPushInboxRow(row: PushInboxDbRow): PushInboxRow {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    source: row.source,
    containerRef: row.container_ref,
    event: row.event,
    attempts: row.attempts,
    nextAttemptAt: toIso(row.next_attempt_at),
    lastError: row.last_error,
    receivedAt: toIso(row.received_at),
  };
}

const PUSH_INBOX_COLUMNS = `tenant_id, id, source, container_ref, event, attempts,
         next_attempt_at, last_error, received_at`;

const INSERT_PUSH_INBOX_SQL = `
  INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event)
  VALUES ($1, $2, $3, $4)
`;

// Atomic claim (push-inbox-store.ts's CLAIM_LEASE_MS doc comment) — an
// UPDATE, not a SELECT: the same statement that selects the due rows also
// moves next_attempt_at forward to $4 (asOf + CLAIM_LEASE_MS), so two
// concurrent claimDue calls for the same (tenant, container_ref) can never
// both claim the same row. Wrapped in a CTE (UPDATE has no ORDER BY of its
// own) so the RETURNING set is still handed back oldest-received-first, the
// same ordering the prior plain-SELECT form provided.
const CLAIM_DUE_PUSH_INBOX_SQL = `
  WITH claimed AS (
    UPDATE connector_push_inbox
    SET next_attempt_at = $4
    WHERE tenant_id = $1 AND container_ref = $2 AND next_attempt_at <= $3
    RETURNING ${PUSH_INBOX_COLUMNS}
  )
  SELECT ${PUSH_INBOX_COLUMNS} FROM claimed ORDER BY received_at ASC, id ASC
`;

const RESCHEDULE_PUSH_INBOX_SQL = `
  UPDATE connector_push_inbox
  SET attempts = $3, next_attempt_at = $4, last_error = $5
  WHERE tenant_id = $1 AND id = $2
`;

const DELETE_PUSH_INBOX_SQL = `
  DELETE FROM connector_push_inbox WHERE tenant_id = $1 AND id = $2
`;

// Deliberately unscoped (no tenant_id predicate, no SET LOCAL) — see
// push-inbox-store.ts's listPendingContainerRefs doc comment for why this is
// the one sanctioned exception in this adapter, and the RLS-role caveat it
// implies for whichever pool connection Phase 4 wires up.
const LIST_PENDING_CONTAINER_REFS_SQL = `
  SELECT DISTINCT tenant_id, container_ref FROM connector_push_inbox
`;

const COUNT_PARKED_SQL = `
  SELECT count(*)::int AS count FROM connector_push_inbox
  WHERE tenant_id = $1 AND container_ref = $2 AND next_attempt_at = $3
`;

// Batched form of COUNT_PARKED_SQL — one GROUP BY query for every container
// a tenant owns, instead of one query per container (push-inbox-store.ts's
// countParkedByTenant doc comment).
const COUNT_PARKED_BY_TENANT_SQL = `
  SELECT container_ref, count(*)::int AS count FROM connector_push_inbox
  WHERE tenant_id = $1 AND next_attempt_at = $2
  GROUP BY container_ref
`;

// Resets EXACTLY the rows currently at the PARKED sentinel for this
// (tenant, containerRef) — same WHERE predicate as COUNT_PARKED_SQL, so
// "how many will this touch" (countParked) and "how many did this touch"
// (unparkContainer's own return value) are always consistent. attempts is
// reset to 0, not merely next_attempt_at — see push-inbox-store.ts's own
// doc comment on unparkContainer for why a stale attempts count would
// undermine the point of a manual redelivery.
// RETURNING id (not a bare UPDATE) — this adapter's own PgPoolClient.query
// port only exposes { rows: T[] } (pg-pool.ts), no driver-level rowCount, so
// the reset count is read off the returned row set instead. next_attempt_at
// is set to the app-injected `asOf` ($4), not the database's own now() (code
// review finding — connectors/health WP7: same discipline as claimDue's own
// injected asOf above, avoiding a DB/app clock-skew gap against the
// immediately-following execute() call's own asOf).
const UNPARK_CONTAINER_SQL = `
  UPDATE connector_push_inbox
  SET attempts = 0, next_attempt_at = $4
  WHERE tenant_id = $1 AND container_ref = $2 AND next_attempt_at = $3
  RETURNING id
`;

// Older = (received_at, id) strictly lower: the same total order claimDue sorts by.
// The anchor's received_at is read in SQL, never round-tripped through a JS Date
// (which would truncate Postgres's microseconds to ms and miss same-ms rows).
export const DELETE_OLDER_FOR_SOURCE_SQL = `
  DELETE FROM connector_push_inbox
  WHERE tenant_id = $1 AND container_ref = $2 AND source = $3
    AND COALESCE(event->'document'->>'sourceId', event->>'sourceId') = $4
    AND (received_at, id) < (
      SELECT received_at, id FROM connector_push_inbox WHERE tenant_id = $1 AND id = $5::uuid
    )
  RETURNING id
`;

export class PgPushInboxStore implements PushInboxStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async enqueue(input: PushInboxEnqueueInput): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      await client.query(INSERT_PUSH_INBOX_SQL, [
        input.tenantId,
        input.source,
        input.containerRef,
        JSON.stringify(input.event),
      ]);
    });
  }

  async claimDue(tenantId: string, containerRef: string, asOf: Date): Promise<PushInboxRow[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const leaseUntil = new Date(asOf.getTime() + CLAIM_LEASE_MS);
      const { rows } = await client.query<PushInboxDbRow>(CLAIM_DUE_PUSH_INBOX_SQL, [
        tenantId,
        containerRef,
        asOf.toISOString(),
        leaseUntil.toISOString(),
      ]);

      return rows.map(toPushInboxRow);
    });
  }

  async reschedule(input: PushInboxRescheduleInput): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      await client.query(RESCHEDULE_PUSH_INBOX_SQL, [
        input.tenantId,
        input.id,
        input.attempts,
        input.nextAttemptAt,
        input.lastError,
      ]);
    });
  }

  async delete(tenantId: string, id: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(DELETE_PUSH_INBOX_SQL, [tenantId, id]);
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

  async countParked(tenantId: string, containerRef: string): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ count: number }>(COUNT_PARKED_SQL, [
        tenantId,
        containerRef,
        PARKED_NEXT_ATTEMPT_AT,
      ]);
      return rows[0]?.count ?? 0;
    });
  }

  async countParkedByTenant(tenantId: string): Promise<ReadonlyMap<string, number>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ container_ref: string; count: number }>(COUNT_PARKED_BY_TENANT_SQL, [
        tenantId,
        PARKED_NEXT_ATTEMPT_AT,
      ]);
      return new Map(rows.map((row) => [row.container_ref, row.count]));
    });
  }

  async unparkContainer(tenantId: string, containerRef: string, asOf: Date): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>(UNPARK_CONTAINER_SQL, [
        tenantId,
        containerRef,
        PARKED_NEXT_ATTEMPT_AT,
        asOf.toISOString(),
      ]);
      return rows.length;
    });
  }

  async deleteOlderForSource(newer: PushInboxRow): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, newer.tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>(DELETE_OLDER_FOR_SOURCE_SQL, [
        newer.tenantId,
        newer.containerRef,
        newer.source,
        pushRowSourceId(newer),
        newer.id,
      ]);
      return rows.length;
    });
  }
}
