// Minimal shapes this module's adapters need from a pg pool/connection —
// just enough to acquire a single connection, run parameterized statements
// on it, and release it. Deliberately not `pg`'s `Pool`/`PoolClient` types
// directly (mirrors tenancy/'s own `PgClient` convention — see
// packages/tenancy/src/adapters/postgres/pg-client.ts), so this stays
// trivially fakeable in unit tests (rule-testing rule 4) without llm-usage/
// depending on `pg`'s types at all. Each module defines its own copy of this
// shape rather than importing another module's or apps/server's (architecture
// rule 5 — a module must never reach back into the composition root).
//
// A single one-shot `PgClient.query` (tenancy/'s shape) is enough for
// `TenantResolver` (one read, no transaction needed), but llm-usage/'s writes
// and reads both need `SET LOCAL app.tenant_id` to apply to a SUBSEQUENT
// statement in the same transaction — that requires checking out one
// physical connection and running BEGIN/SET LOCAL/.../COMMIT on it, which a
// pool's own auto-acquire-per-call `query()` cannot guarantee. Hence `PgPool`
// here models `connect()` returning a releasable connection, not just a bare
// `query()`.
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
 * (spec-tenancy.md decision 2). Phase 1 only ever populates `'default'`, but
 * the resolve-then-acquire mechanism below never special-cases it.
 */
export type TenantPoolMap = { default: PgPool } & Record<string, PgPool>;
