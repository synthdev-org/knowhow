// The acquire-then-scope sequence for `webhook_container`'s management path
// (every write and non-bootstrapping read `pg-webhook-container-store.ts`
// performs), implemented once here and reused by that one adapter — a
// module-internal helper (not exported from the barrel), same convention as
// `packages/identity/src/adapters/postgres/tenant-scoped.ts`,
// `packages/accounts/src/adapters/postgres/tenant-scoped.ts`, and
// `packages/llm-usage/src/adapters/postgres/tenant-scoped.ts`: each
// tenant-owning module hand-rolls this exact shape itself (architecture rule
// 5), never imports another module's.
//
// Unlike `connectors-runtime`'s own copy (which resolves `db_target` via an
// injected `TenantResolver`/`TenantPoolMap`), this one takes no
// `TenantResolver` — `connectors/webhook` has no module-graph edge to
// `tenancy/` at all (tools/module-graph.json: this module depends only on
// `connectors-runtime` and `identity`), and by the time `webhook_container`
// is ever looked up, `identity/`'s `WebhookTokenResolver` has ALREADY run the
// tenant-usability gate (spec-webhook-connector.md "Request flow" step 2,
// before step 3's container lookup) — there is no second usability check to
// perform here, only `SET LOCAL app.tenant_id` against the one fixed default
// pool the composition root hands this adapter, mirroring `identity/`'s own
// "pinned to the default pool" reasoning for `identity.webhook_token`
// (that migration's own header comment) and `accounts/`'s identical
// "every entry path is a lookup that yields the tenant" pattern.
//
// `SET LOCAL` is transaction-scoped and reverts at COMMIT/ROLLBACK — with no
// explicit transaction, each statement is its own implicit transaction, so a
// bare `SET LOCAL` followed by a separate `query()` call would silently NOT
// apply to that second statement. Every call site must therefore run inside
// an explicit BEGIN...COMMIT, which is what this helper provides.

import type { PgPool, PgPoolClient } from "./pg-pool.js";

/** Copied verbatim from `packages/tenancy/src/adapters/postgres/rls-template.ts`'s
 *  exported `SET_LOCAL_TENANT_ID_SQL` — NOT imported from `@knowhow/tenancy`,
 *  since this module has no dependency edge to `tenancy/` (see header
 *  comment). `set_config`'s third argument (`is_local = true`) gives it
 *  `SET LOCAL`'s transaction-scoped semantics, never `SET`'s
 *  connection-scoped ones. */
const SET_LOCAL_TENANT_ID_SQL = "SELECT set_config('app.tenant_id', $1, true)";

/**
 * Acquires a connection from `pool`, runs `fn` inside a transaction with
 * `app.tenant_id` already set via `SET LOCAL`, then commits (or rolls back
 * and rethrows on failure) and always releases the connection.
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
      // Best-effort rollback — mirrors identity/'s and accounts/'s
      // convention; releasing the connection below is what actually matters
      // for pool health if the connection itself is unusable.
    });
    throw error;
  } finally {
    client.release();
  }
}
