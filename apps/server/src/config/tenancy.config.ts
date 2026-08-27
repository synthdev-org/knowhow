// Config namespace: TENANCY_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — this loader reads only its own module's env vars).
//
// Phase 0 stub: `tenancy/`'s real pool wiring (per-tenant `db_target` routing,
// spec-tenancy.md decision 3) lands in Phase 1. Today this only surfaces the
// one var needed to declare the fixed default-pool connection string that
// `main.ts`'s tenant pool map keys as `'default'`.

export interface TenancyConfig {
  /** Connection string for the always-present 'default' pool/tenant. */
  defaultDbUrl?: string;
}

export function loadTenancyConfig(): TenancyConfig {
  return {
    defaultDbUrl: process.env.TENANCY_DEFAULT_DB_URL,
  };
}
