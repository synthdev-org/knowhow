// Minimal shapes this module's adapters need from a pg pool/connection —
// just enough to acquire a single connection, run parameterized statements
// on it, and release it. Deliberately not `pg`'s `Pool`/`PoolClient` types
// directly (mirrors tenancy/'s own `PgClient` convention and llm-usage/'s and
// indexing/'s own copies of this exact shape — see
// packages/llm-usage/src/adapters/postgres/pg-pool.ts and
// packages/indexing/src/adapters/postgres/pg-pool.ts), so this stays
// trivially fakeable in unit tests (rule-testing rule 4) without
// connectors/runtime/ depending on `pg`'s types at all. Each module defines
// its own copy of this shape rather than importing another module's or
// apps/server's (architecture rule 5 — a module must never reach back into
// another module's internals or the composition root for this).
//
// `SyncStateStore.upsert`/`get`/`listByInstance` all need `SET LOCAL
// app.tenant_id` to apply to the statement(s) they run — that requires
// checking out one physical connection and running BEGIN/SET LOCAL/.../COMMIT
// on it, which a pool's own auto-acquire-per-call `query()` cannot guarantee.
// Hence `PgPool` here models `connect()` returning a releasable connection,
// not just a bare `query()`.
export interface PgConnection {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface PgPoolClient extends PgConnection {
  release(): void;
}

export interface PgPool {
  connect(): Promise<PgPoolClient>;
}

/**
 * The composition root's tenant pool map, keyed by `db_target` (the routing
 * key `TenantResolver.resolve()` returns), with a required `'default'` entry
 * (spec-tenancy.md decision 2).
 */
export type TenantPoolMap = { default: PgPool } & Record<string, PgPool>;
