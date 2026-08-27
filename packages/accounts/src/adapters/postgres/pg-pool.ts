// Minimal shape this module's management-path (write and non-bootstrapping-
// read) adapters need from a pg pool/connection — just enough to acquire a
// single connection, run parameterized statements on it, and release it.
// Deliberately not `pg`'s `Pool`/`PoolClient` types directly (mirrors
// packages/identity/src/adapters/postgres/pg-pool.ts's own copy of this exact
// shape), so this stays trivially fakeable in unit tests (rule-testing rule
// 4) without `accounts/` depending on `pg`'s types at all. Each module
// defines its own copy rather than importing another module's (architecture
// rule 5/7).
//
// No `TenantPoolMap`/`db_target` routing here, unlike indexing/'s or
// llm-usage/'s copies of this shape — `accounts/` is pinned to a single
// default pool always (spec-accounts.md "The bootstrapping exception" /
// Decision log #11: every entry path into this module is a lookup that
// *yields* the tenant, so it cannot be routed by an answer it hasn't
// produced yet). `SET LOCAL app.tenant_id` is still issued on every
// management-path transaction — pinning fixes *which instance*, not the
// isolation mechanism — which is why `connect()` still returns a releasable
// connection rather than a bare auto-acquiring `query()`.
export interface PgConnection {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface PgPoolClient extends PgConnection {
  release(): void;
}

export interface PgPool {
  connect(): Promise<PgPoolClient>;
}
