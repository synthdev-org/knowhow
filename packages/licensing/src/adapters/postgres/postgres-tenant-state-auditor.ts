// Postgres-backed `TenantStateAuditor` implementation (architecture rule 3),
// backing the `licensing.tenant_ids_with_state` SECURITY DEFINER function
// (migrations/0002_create_tenant_state.sql). Runs WITHOUT any `app.tenant_id`
// session variable set at all, by design — this is a legitimate cross-tenant
// read for the reconciliation job (domain/tenant-state-auditor.ts's own
// header comment), not a tenant-scoped request, so it deliberately bypasses
// the `tenant_isolation` RLS policy via the function's owner privilege
// rather than going through `PostgresTenantLicenseStore`'s per-tenant `SET
// LOCAL` sequence.

import type { TenantStateAuditor } from "../../domain/tenant-state-auditor.js";
import type { PgPool } from "./pg-pool.js";

const LIST_TENANT_IDS_WITH_STATE_SQL = "SELECT tenant_id FROM licensing.tenant_ids_with_state($1)";

interface TenantIdRow {
  tenant_id: string;
}

export class PostgresTenantStateAuditor implements TenantStateAuditor {
  constructor(private readonly pool: PgPool) {}

  async listTenantIdsWithState(tenantIds: readonly string[]): Promise<ReadonlySet<string>> {
    const client = await this.pool.connect();

    try {
      const { rows } = await client.query<TenantIdRow>(LIST_TENANT_IDS_WITH_STATE_SQL, [
        // pg encodes a JS array bound against a UUID[]-typed SQL parameter
        // correctly on its own — no manual `{a,b,c}` literal formatting
        // needed.
        [...tenantIds],
      ]);
      return new Set(rows.map((row) => row.tenant_id));
    } finally {
      client.release();
    }
  }
}
