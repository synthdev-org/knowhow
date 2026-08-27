// The resolve-then-acquire sequence (docs/plans/plan-phase-1.md "1. tenancy/"
// — "each *consuming* module's adapter runs (defined [in tenancy/], run
// there): resolve tenantID -> dbTarget -> pool -> acquire connection ->
// SET LOCAL app.tenant_id before any tenant-scoped query"), implemented once
// here and reused by both this module's adapters (`PgUsageRecorder` and
// `PgUsageQuery`) rather than duplicated in each — this is a module-internal
// helper (not exported from the barrel), so sharing it across this module's
// own two adapter classes crosses no module boundary and needs no port.
//
// `SET LOCAL` is transaction-scoped and reverts at COMMIT/ROLLBACK — with no
// explicit transaction, each statement is its own implicit transaction, so a
// bare `SET LOCAL` followed by a separate `query()` call would silently NOT
// apply to that second statement. Every call site must therefore run inside
// an explicit BEGIN...COMMIT, which is what this helper provides.

import type { TenantResolver } from "@knowhow/tenancy";
import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import type { PgPoolClient, TenantPoolMap } from "./pg-pool.js";

/**
 * Resolves `tenantID`, acquires a connection from the pool its `dbTarget`
 * routes to, runs `fn` inside a transaction with `app.tenant_id` already set
 * via `SET LOCAL`, then commits (or rolls back and rethrows on failure) and
 * always releases the connection. Throws if the tenant is not usable —
 * callers (this module's app use cases) may also validate ahead of this via
 * their own `TenantResolver` dependency, but the adapter must not skip its
 * own validation just because a caller already did (defense in depth; also
 * the only place that actually knows the pool-routing key).
 */
export async function withTenantScopedConnection<T>(
  pools: TenantPoolMap,
  tenantResolver: TenantResolver,
  tenantID: string,
  fn: (client: PgPoolClient) => Promise<T>,
): Promise<T> {
  const resolution = await tenantResolver.resolve(tenantID);

  if (!resolution.ok) {
    throw new Error(`cannot access llm-usage data: tenant "${tenantID}" is ${resolution.reason}`);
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
      // Best-effort rollback — the connection may already be unusable if the
      // original error was a connection-level failure; releasing it below is
      // what actually matters for pool health.
    });
    throw error;
  } finally {
    client.release();
  }
}
