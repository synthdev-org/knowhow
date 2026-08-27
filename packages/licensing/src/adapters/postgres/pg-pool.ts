// The transactional pg-pool shape and the shared "SET LOCAL app.tenant_id +
// assertTenantContext" transaction wrapper used by every writer against a
// `licensing.*` tenant-scoped table — both the managed-mode
// `PostgresTenantLicenseStore` (excluded from self-hosted builds,
// spec-licensing.md Decision 4) AND `TenantEntitlementWriterImpl`'s
// `grantTrial` (constructed in every mode, since self-hosted trials still
// need to land a row). Split into its own leaf file, separate from
// `postgres-tenant-license-store.ts`, specifically so a dual-mode consumer
// like `TenantEntitlementWriterImpl` can import `withTenantTransaction`
// without also pulling in that file's managed-only `READ_TENANT_STATE_SQL`
// read path — tools/build-bundle.mjs's self-hosted exclusion stub only
// intercepts imports FROM packages/licensing/src/index.ts (the barrel), so
// any other file deep-importing postgres-tenant-license-store.ts directly
// would drag the excluded module into the self-hosted bundle for real. This
// file is never excluded, so a deep import here is safe in both modes.
//
// `SET_LOCAL_TENANT_ID_SQL` below is copied verbatim from
// packages/tenancy/src/adapters/postgres/rls-template.ts's own constant of
// the same name, NOT imported from `@knowhow/tenancy` — licensing/ is a
// deliberate "true leaf" module (zero workspace package.json dependencies),
// so importing it would break that property. Keep this literal in sync with
// tenancy/'s own if it ever changes.

import { assertTenantContext } from "../../domain/tenant-context.js";

/**
 * Minimal shape this module needs from a pg pool — acquire a single
 * connection, run parameterized statements on it, release it. Deliberately
 * not `pg`'s own `Pool`/`PoolClient` types (mirrors
 * packages/identity/src/adapters/postgres/pg-pool.ts's convention), so this
 * stays trivially fakeable in unit tests without licensing/ depending on
 * `pg`'s types at the port boundary.
 */
export interface PgPoolClient {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}

export interface PgPool {
  connect(): Promise<PgPoolClient>;
}

const SET_LOCAL_TENANT_ID_SQL = "SELECT set_config('app.tenant_id', $1, true)";

const READ_CURRENT_TENANT_SETTING_SQL = "SELECT current_setting('app.tenant_id', true) AS t";

interface CurrentSettingRow {
  t: string | null;
}

/**
 * The shared BEGIN/SET LOCAL app.tenant_id + assertTenantContext + COMMIT/
 * ROLLBACK wrapper — every writer against a `licensing.*` tenant-scoped
 * table reuses this exact defense-in-depth sequence instead of hand-rolling
 * a second copy of the SQL literals and the tenant-context assertion.
 */
export async function withTenantTransaction<T>(
  pool: PgPool,
  tenantId: string,
  fn: (client: PgPoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId]);

    const { rows } = await client.query<CurrentSettingRow>(READ_CURRENT_TENANT_SETTING_SQL);
    assertTenantContext(rows[0]?.t ?? null, tenantId);

    const result = await fn(client);

    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // Best-effort rollback — mirrors identity/'s tenant-scoped.ts
      // convention; releasing the connection below is what actually
      // matters for pool health if the connection itself is unusable. Any
      // thrown error, including a `RlsTenantMismatchError` from the
      // assertTenantContext call above, always rolls back and rethrows
      // unchanged — no special-casing here.
    });
    throw error;
  } finally {
    client.release();
  }
}
