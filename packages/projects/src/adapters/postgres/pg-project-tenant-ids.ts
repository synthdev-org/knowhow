// Backs `ProjectTenantIds` with the SECURITY DEFINER function of migration 0002. Runs on the default pool, like
// wiki's `listActiveTenantIds`: a tenant routed to a dedicated `db_target` is not enumerated here (documented limit).

import type { ProjectTenantIds } from "../../app/list-active-project-sources.js";
import type { TenantPoolMap } from "./pg-pool.js";

export class PgProjectTenantIds implements ProjectTenantIds {
  constructor(private readonly pools: TenantPoolMap) {}

  async list(): Promise<readonly string[]> {
    const pool = this.pools.default;
    if (!pool) throw new Error("no default connection pool registered");
    const client = await pool.connect();
    try {
      const { rows } = await client.query<{ tenant_id: string }>("SELECT tenant_id FROM project_source_active_tenant_ids()");
      return rows.map((r) => r.tenant_id);
    } finally {
      client.release();
    }
  }
}
