// The acquire-then-scope sequence for identity/'s management path (every
// tenant-scoped write and read against `identity.api_key` and
// `identity.wiki_ingress`), implemented once here and reused by all four
// management-path adapters (PgApiKeyIssuer, PgApiKeyLister, PgApiKeyRevoker,
// PgWikiIngressIssuer) rather than duplicated in each — a module-internal
// helper (not exported from the barrel), same convention as
// packages/accounts/src/adapters/postgres/tenant-scoped.ts,
// packages/llm-usage/src/adapters/postgres/tenant-scoped.ts and
// packages/indexing/src/adapters/postgres/tenant-scoped.ts: each
// tenant-owning module hand-rolls this exact shape itself (architecture rule
// 5), never imports another module's.
//
// Like accounts/'s copy (and unlike indexing/'s), this one takes no
// `TenantResolver`/`TenantPoolMap` — identity/'s tables are pinned to the
// one fixed default pool always (its migration's own FK-to-tenancy.tenant
// comment: "both identity.* and tenancy.tenant are pinned to the same
// default pool — never db_target-routed"), so there is no `db_target` to
// resolve or route through; the composition root hands the adapters a single
// `PgPool`.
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
 * `packages/accounts/src/adapters/postgres/tenant-scoped.ts`'s
 * `withManagementConnection` transaction/catch/finally shape exactly.
 */
export async function withTenantConnection<T>(
  pool: PgPool,
  tenantId: string,
  fn: (client: PgPoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId]);

    const result = await fn(client);

    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // Best-effort rollback — mirrors accounts/'s and indexing/'s
      // convention; releasing the connection below is what actually matters
      // for pool health if the connection itself is unusable.
    });
    throw error;
  } finally {
    client.release();
  }
}
