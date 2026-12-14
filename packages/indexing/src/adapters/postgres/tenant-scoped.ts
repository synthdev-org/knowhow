// The resolve-then-acquire sequence (spec-tenancy.md "Composition root
// wiring"; plan-phase-2.md "TenantResolver" — "resolve(tenantID) -> pick the
// pool -> acquire a connection -> SET LOCAL app.tenant_id as the first
// statement in the transaction"), implemented once here and reused by both
// of this module's Postgres adapters (`PgDocumentStore` and `PgVectorStore`)
// rather than duplicated in each — a module-internal helper (not exported
// from the barrel), same convention as
// packages/llm-usage/src/adapters/postgres/tenant-scoped.ts and
// packages/identity/'s own copy: each tenant-owning module hand-rolls this
// exact shape itself (architecture rule 5), never imports another module's.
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
 * always releases the connection. Throws if the tenant is not usable
 * (`{ ok: false }` — a tenant-unusable ingest is a failed remote call the
 * runtime handles, not a partial success, per plan-phase-2.md's
 * `TenantResolver` section).
 */
export async function withTenantScopedConnection<T>(
  pools: TenantPoolMap,
  tenantResolver: TenantResolver,
  tenantID: string,
  fn: (client: PgPoolClient) => Promise<T>,
  // Optional: bounds every statement in this transaction (Postgres-side cancel), one extra round trip.
  options: { statementTimeoutMs?: number } = {},
): Promise<T> {
  const resolution = await tenantResolver.resolve(tenantID);

  if (!resolution.ok) {
    throw new Error(`cannot access indexing data: tenant "${tenantID}" is ${resolution.reason}`);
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
    if (options.statementTimeoutMs !== undefined) {
      await client.query("SELECT set_config('statement_timeout', $1, true)", [String(options.statementTimeoutMs)]);
    }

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
