// Resolve-then-acquire (spec-tenancy.md): resolve tenant -> db_target -> pool -> connection, then run `fn` in an explicit
// transaction with `app.tenant_id` set via `SET LOCAL` (transaction-scoped, so it needs the BEGIN...COMMIT this provides).
// Module-internal; not exported from the barrel.

import type { TenantResolver } from "@knowhow/tenancy";
import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import type { PgPoolClient, TenantPoolMap } from "./pg-pool.js";

export async function withTenantScopedConnection<T>(
  pools: TenantPoolMap,
  tenantResolver: TenantResolver,
  tenantID: string,
  fn: (client: PgPoolClient) => Promise<T>,
): Promise<T> {
  const resolution = await tenantResolver.resolve(tenantID);
  if (!resolution.ok) {
    throw new Error(`cannot access conventions data: tenant "${tenantID}" is ${resolution.reason}`);
  }

  const poolKey = resolution.dbTarget ?? "default";
  const pool = pools[poolKey];
  if (!pool) {
    throw new Error(`no connection pool registered for db_target "${poolKey}"`);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantID]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // best effort: the connection may already be unusable
    });
    throw error;
  } finally {
    client.release();
  }
}
