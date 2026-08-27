// Minimal shape this module's WRITE adapter (PgApiKeyIssuer) needs from a pg
// pool/connection — just enough to acquire a single connection, run
// parameterized statements on it, and release it. Deliberately not `pg`'s
// `Pool`/`PoolClient` types directly (mirrors tenancy/'s own `PgClient`
// convention and indexing/'s own copy of this exact shape — see
// packages/indexing/src/adapters/postgres/pg-pool.ts), so this stays
// trivially fakeable in unit tests (rule-testing rule 4) without identity/
// depending on `pg`'s types at all. Each module defines its own copy rather
// than importing another module's (architecture rule 5/7).
//
// `identity.api_key`'s management-path INSERT is governed by the same
// tenant_isolation RLS policy identity/'s migration reuses from tenancy/'s
// template — `SET LOCAL app.tenant_id` must apply to the SAME physical
// connection the following INSERT runs on, which a pool's own
// auto-acquire-per-call `query()` cannot guarantee. Hence `PgPool` here
// models `connect()` returning a releasable connection, not just a bare
// `query()` (identity/'s READ-only adapters, PgApiKeyStore/PgTenantResolver-
// style, keep using the simpler `PgClient` — this richer shape is additive,
// only for the one adapter that needs a transaction).
export interface PgConnection {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface PgPoolClient extends PgConnection {
  release(): void;
}

export interface PgPool {
  connect(): Promise<PgPoolClient>;
}
