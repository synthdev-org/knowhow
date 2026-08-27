// Postgres-backed `TenantLister` implementation (architecture rule 3 —
// adapters implement domain-defined ports; naming convention: `domain`
// defines `TenantLister`, this adapter package provides `PgTenantLister`).
//
// Reads `tenancy.tenant` (migrations/0001_create_tenant.sql). Per
// spec-tenancy.md's Decision log #8: this table carries no RLS and this
// port applies no dbTarget routing (the reconciliation job runs against the
// default pool only) — so, unlike a tenant-owned table, this is a plain
// query with no set_config/tenant-context ceremony at all. Mirrors
// `PgTenantResolver`/`PgTenantProvisioner`'s "wired to exactly one fixed
// connection, wiring choice lives in the composition root" convention.
//
// `listCreatedBefore` deliberately has NO lower bound on age — the sole
// consumer (`TenantEntitlementReconciliation`, spec-licensing.md Decision
// 4) must keep finding an orphaned tenant regardless of how old it is (its
// own age-bucket metric has an open-ended "7d+" bucket specifically for
// this), so an upper-bound cutoff would silently stop alerting on
// long-neglected orphans — a behavior/spec change, not a perf fix. What
// this CAN safely bound is how much of that result a single round trip
// materializes: `listCreatedBefore` pages through the table via keyset
// pagination (ORDER BY created_at, id — see migrations/
// 0002_add_tenant_created_at_index.sql's covering index) instead of one
// unbounded `SELECT`, so no single query plan has to sort/materialize the
// entire table at once as it grows. The full result is still accumulated
// and returned (the `TenantLister` port's contract, matched by
// `TenantEntitlementReconciliation.run()`'s single-pass diff against
// `TenantStateAuditor.listTenantIdsWithState`) — a persisted sweep cursor
// that bounds *total* per-run work as the table grows indefinitely would be
// a genuine redesign of the job's incremental-sweep semantics, not a
// drop-in change here; left as a known follow-up, not silently absorbed
// into this fix.

import type { TenantLister, TenantSummary } from "../../domain/tenant-lister.js";
import type { PgClient } from "./pg-client.js";

interface TenantRow {
  id: string;
  created_at: string | Date;
}

const SELECT_TENANTS_CREATED_BEFORE_PAGE_SQL = `
  SELECT id, created_at
  FROM tenancy.tenant
  WHERE created_at < $1 AND (created_at, id) > ($2, $3)
  ORDER BY created_at, id
  LIMIT $4
`;

/** Rows per page — bounds each individual query's result size/sort work
 * regardless of total table size; the loop below still visits every
 * matching row overall. */
const PAGE_SIZE = 1000;

/** Keyset pagination's own sentinel "before any real row" tuple — `id` is a
 * `UUID PRIMARY KEY` (migrations/0001_create_tenant.sql), so the all-zero
 * UUID sorts before every real (random, gen_random_uuid()-generated) id at
 * any timestamp, including the epoch. */
const EPOCH = new Date(0);
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

function toTenantSummary(row: TenantRow): TenantSummary {
  return {
    id: row.id,
    // node-pg returns TIMESTAMPTZ columns already parsed as `Date`; the
    // `string` branch only exists for fakes in unit tests that hand back
    // raw ISO strings, so this stays a real `Date` either way.
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  };
}

export class PgTenantLister implements TenantLister {
  constructor(private readonly client: PgClient) {}

  async listCreatedBefore(cutoff: Date): Promise<TenantSummary[]> {
    const results: TenantSummary[] = [];
    let cursorCreatedAt = EPOCH;
    let cursorId = NIL_UUID;

    for (;;) {
      const { rows } = await this.client.query<TenantRow>(SELECT_TENANTS_CREATED_BEFORE_PAGE_SQL, [
        cutoff,
        cursorCreatedAt,
        cursorId,
        PAGE_SIZE,
      ]);
      if (rows.length === 0) break;

      for (const row of rows) {
        results.push(toTenantSummary(row));
      }

      const last = rows[rows.length - 1];
      cursorCreatedAt = last.created_at instanceof Date ? last.created_at : new Date(last.created_at);
      cursorId = last.id;

      if (rows.length < PAGE_SIZE) break;
    }

    return results;
  }
}
