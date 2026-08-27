// Postgres-backed `TenantResolver` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `TenantResolver`, this adapter package provides `PgTenantResolver`).
//
// Reads `tenancy.tenant` (migrations/0001_create_tenant.sql). `tenancy/`'s
// own adapter is wired at the composition root to exactly one fixed
// connection (the default pool) — never routed through the pool-map
// mechanism it exists to provide everyone else (spec-tenancy.md decision 3).
// That wiring choice lives in apps/server's composition root, not here; this
// class only needs *a* `PgClient`, whichever connection it's handed.

import type { TenantResolution, TenantResolver } from "../../domain/tenant-resolver.js";
import type { PgClient } from "./pg-client.js";

interface TenantRow {
  status: "active" | "suspended" | "offboarding";
  db_target: string | null;
}

const SELECT_TENANT_BY_ID_SQL = "SELECT status, db_target FROM tenancy.tenant WHERE id = $1";

export class PgTenantResolver implements TenantResolver {
  constructor(private readonly client: PgClient) {}

  async resolve(tenantID: string): Promise<TenantResolution> {
    const { rows } = await this.client.query<TenantRow>(SELECT_TENANT_BY_ID_SQL, [tenantID]);
    const row = rows[0];

    if (!row) {
      return { ok: false, reason: "not_found" };
    }
    if (row.status === "suspended") {
      return { ok: false, reason: "suspended" };
    }
    if (row.status === "offboarding") {
      return { ok: false, reason: "offboarding" };
    }

    return { ok: true, dbTarget: row.db_target };
  }
}
