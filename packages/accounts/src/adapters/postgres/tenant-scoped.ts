// The acquire-then-scope sequence for accounts/'s management path (every
// write and every non-bootstrapping read against `accounts.user`,
// `accounts.invitation`, `accounts.session`, `accounts.password_reset`),
// implemented once here and reused by all four repository adapters rather
// than duplicated in each — a module-internal helper (not exported from the
// barrel), same convention as
// packages/llm-usage/src/adapters/postgres/tenant-scoped.ts and
// packages/indexing/src/adapters/postgres/tenant-scoped.ts: each
// tenant-owning module hand-rolls this exact shape itself (architecture rule
// 5), never imports another module's.
//
// Unlike those two modules' copies, this one takes no `TenantResolver`/
// `TenantPoolMap` — `accounts/` is pinned to one fixed default-pool
// connection always (spec-accounts.md "The bootstrapping exception" /
// Decision log #11), so there is no `db_target` to resolve or route through;
// the composition root hands this a single `PgPool`.
//
// `SET LOCAL` is transaction-scoped and reverts at COMMIT/ROLLBACK — with no
// explicit transaction, each statement is its own implicit transaction, so a
// bare `SET LOCAL` followed by a separate `query()` call would silently NOT
// apply to that second statement. Every call site must therefore run inside
// an explicit BEGIN...COMMIT, which is what this helper provides.

import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";

/**
 * Acquires a connection from `pool`, runs `fn` inside a transaction with
 * `app.tenant_id` already set via `SET LOCAL`, then commits (or rolls back
 * and rethrows on failure) and always releases the connection. Mirrors
 * `packages/identity/src/adapters/postgres/pg-api-key-issuer.ts`'s
 * transaction/catch/finally shape exactly.
 */
export async function withManagementConnection<T>(
  pool: PgPool,
  tenantID: string,
  fn: (client: PgPoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantID]);

    const result = await fn(client);

    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // Best-effort rollback — mirrors identity/'s and indexing/'s
      // convention; releasing the connection below is what actually matters
      // for pool health if the connection itself is unusable.
    });
    throw error;
  } finally {
    client.release();
  }
}

/**
 * True for a Postgres unique-violation error (`error.code === '23505'`) —
 * how the `pg` driver surfaces it (rule-testing rule 2 — assert on the
 * observable shape, not a library-specific error class the fake-port unit
 * tests wouldn't have anyway).
 */
export function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "23505"
  );
}
