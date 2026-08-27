// The managed-mode write surface's Postgres implementation (spec-licensing.md
// Decision 5). `grantTrial` needs its own `ON CONFLICT (tenant_id) DO
// NOTHING` statement — distinct from `TenantLicenseStore.write`'s `DO
// UPDATE` (used by `setLapsed`/`clear`, both deliberately overwriting
// semantics) — because Decision 5's idempotency guarantee is precise:
// "writes only when no row exists yet for that tenantId... a retried call
// after a crash is therefore a true no-op if the first attempt already
// landed (never a second, later, or shorter trial window)." Reuses
// `./pg-pool.js`'s `PgPool`/`PgPoolClient` shape AND its exported
// `withTenantTransaction` helper for the SET LOCAL app.tenant_id +
// assertTenantContext defense-in-depth wrapper, rather than a second
// hand-rolled copy of that BEGIN/SET/COMMIT/ROLLBACK sequence. Imported from
// `pg-pool.js` directly, NOT from `postgres-tenant-license-store.js` (which
// re-exports the same names) — this class is constructed in every build
// variant (self-hosted trials still need `grantTrial` to land), but
// `postgres-tenant-license-store.ts` also contains the managed-mode-only
// `PostgresTenantLicenseStore` read path that tools/build-bundle.mjs must
// exclude from self-hosted bundles, and its exclusion stub only intercepts
// imports of that file FROM the package barrel. Importing it here instead
// would silently defeat the exclusion and pull the excluded module into
// every self-hosted build's module graph.
import type { TenantEntitlementWriter } from "../domain/tenant-entitlement-writer.js";
import type { TenantLicenseStore } from "../domain/tenant-license-store.js";
import { withTenantTransaction, type PgPool, type PgPoolClient } from "../adapters/postgres/pg-pool.js";

const GRANT_TRIAL_SQL = `
  INSERT INTO licensing.tenant_state (tenant_id, not_valid_since, not_valid_reason, updated_at)
  VALUES ($1, $2, 'trial_expired', now())
  ON CONFLICT (tenant_id) DO NOTHING
`;

/** Which of this class's three writes just completed — the metric label for
 * `licensing_tenant_entitlement_write_total`. */
export type TenantEntitlementWriteAction = "grantTrial" | "setLapsed" | "clear";

export class TenantEntitlementWriterImpl implements TenantEntitlementWriter {
  /**
   * @param onWrite Optional observability callback, invoked after each method
   * completes WITHOUT throwing — "every write attempt that didn't throw",
   * matching `RefreshLicenseState`'s own "log every persist() call"
   * semantics, so `grantTrial` reports even when its `ON CONFLICT DO NOTHING`
   * was a true no-op (the caller cannot tell, and neither should the metric
   * pretend to). Exists so the composition root can increment a real OTel
   * counter without this package importing `@opentelemetry/api` — licensing/
   * is a true leaf with zero npm dependencies (spec-licensing.md Decision 4),
   * the same pattern `TenantEntitlementReconciliation`'s `onOrphanedTenant`
   * uses in apps/server. Optional, so no existing call site breaks.
   */
  constructor(
    private readonly pool: PgPool,
    private readonly tenantLicenseStore: Pick<TenantLicenseStore, "write">,
    private readonly onWrite: (tenantId: string, action: TenantEntitlementWriteAction) => void = () => undefined,
  ) {}

  /** Schedules a FUTURE `notValidSince` (`expiresAt`) with reason
   * `trial_expired` — a no-op if a row already exists for this tenant. */
  async grantTrial(tenantId: string, expiresAt: Date): Promise<void> {
    await withTenantTransaction(this.pool, tenantId, async (client: PgPoolClient) => {
      await client.query(GRANT_TRIAL_SQL, [tenantId, expiresAt]);
    });
    // AFTER the transaction committed, never inside the try `withTenantTransaction`
    // wraps internally — a rolled-back/thrown attempt must not report a write.
    this.onWrite(tenantId, "grantTrial");
  }

  async setLapsed(tenantId: string, reason: "subscription_lapsed" | "suspended", asOf: Date): Promise<void> {
    await this.tenantLicenseStore.write(tenantId, { notValidSince: asOf, notValidReason: reason });
    this.onWrite(tenantId, "setLapsed");
  }

  /** Renewed/paid — valid again, indefinitely. */
  async clear(tenantId: string): Promise<void> {
    await this.tenantLicenseStore.write(tenantId, { notValidSince: null, notValidReason: null });
    this.onWrite(tenantId, "clear");
  }
}

export type { PgPool, PgPoolClient };
