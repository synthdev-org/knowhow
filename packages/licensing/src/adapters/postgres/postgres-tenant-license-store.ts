// Postgres-backed `TenantLicenseStore` implementation (architecture rule 3),
// backing `licensing.tenant_state` (managed mode, spec-licensing.md Decision
// 4, migrations/0002_create_tenant_state.sql). Every read/write runs inside
// its own BEGIN/COMMIT with `SET LOCAL app.tenant_id` set first — the same
// resolve-then-acquire sequence tenancy/'s RLS template mandates (`SET
// LOCAL` is transaction-scoped; a bare `SET` can leak a tenant's scope
// across a pooled connection under a transaction-mode pooler).
//
// The `PgPool`/`PgPoolClient` shapes and the `withTenantTransaction` wrapper
// (BEGIN/SET LOCAL app.tenant_id/assertTenantContext/COMMIT/ROLLBACK) live in
// `./pg-pool.js`, not here — deliberately split out so a dual-mode consumer
// like `../../app/tenant-entitlement-writer-impl.ts` (constructed in every
// build variant) can import the transaction wrapper without deep-importing
// THIS file, whose `READ_TENANT_STATE_SQL` read path below is excluded from
// self-hosted builds (spec-licensing.md Decision 4;
// tools/build-bundle.mjs's exclusion stub only intercepts imports from the
// package barrel, so any other importer of this file would defeat it). Both
// types and the function are re-exported below for existing importers.
//
// After `SET LOCAL`, this adapter reads `current_setting('app.tenant_id',
// true)` straight back and asserts it equals the requested `tenantId`
// (domain/tenant-context.ts's `assertTenantContext`) before touching the
// table — defense-in-depth against a hypothetical `set_config` no-op, a
// missed `SET LOCAL`, or non-transactional session reuse under a pooler bug
// (spec-licensing.md Decision 4's own stated concern). A mismatch throws
// `RlsTenantMismatchError`, which propagates out of read()/write()
// uncaught — `ManagedTenantSource` treats this as a config bug that must
// always surface, never absorbed by its stale-on-error cache. JUDGMENT
// CALL: the brief describes this check under `read()` specifically, but
// this adapter runs it inside the shared BEGIN/SET/COMMIT wrapper both
// read() and write() use, so write() gets the identical defense-in-depth —
// the alternative (checking only on the read path) would leave a write
// silently unguarded against the exact pooler-reuse hazard the check exists
// to catch.

import type { PersistedTenantState, TenantLicenseStore } from "../../domain/tenant-license-store.js";
import { withTenantTransaction, type PgPool, type PgPoolClient } from "./pg-pool.js";

export { withTenantTransaction };
export type { PgPool, PgPoolClient };

const READ_TENANT_STATE_SQL = `
  SELECT not_valid_since, not_valid_reason
  FROM licensing.tenant_state
  WHERE tenant_id = $1
`;

const WRITE_TENANT_STATE_SQL = `
  INSERT INTO licensing.tenant_state (tenant_id, not_valid_since, not_valid_reason, updated_at)
  VALUES ($1, $2, $3, now())
  ON CONFLICT (tenant_id) DO UPDATE SET
    not_valid_since = EXCLUDED.not_valid_since,
    not_valid_reason = EXCLUDED.not_valid_reason,
    updated_at = now()
`;

interface TenantStateRow {
  not_valid_since: string | Date | null;
  not_valid_reason: PersistedTenantState["notValidReason"];
}

export class PostgresTenantLicenseStore implements TenantLicenseStore {
  constructor(private readonly pool: PgPool) {}

  async read(tenantId: string): Promise<PersistedTenantState | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<TenantStateRow>(READ_TENANT_STATE_SQL, [tenantId]);
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        notValidSince: row.not_valid_since === null ? null : new Date(row.not_valid_since),
        notValidReason: row.not_valid_reason,
      };
    });
  }

  async write(tenantId: string, state: PersistedTenantState): Promise<void> {
    await withTenantTransaction(this.pool, tenantId, async (client) => {
      await client.query(WRITE_TENANT_STATE_SQL, [tenantId, state.notValidSince, state.notValidReason]);
    });
  }
}
