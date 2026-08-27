// Minimal shape this module's adapter needs from a pg pool/connection — just
// enough to acquire a single connection, run parameterized statements on it,
// and release it. Deliberately not `pg`'s `Pool`/`PoolClient` types directly
// (mirrors `packages/identity/src/adapters/postgres/pg-pool.ts`'s own
// convention — each module defines its own copy rather than importing
// another module's, architecture rule 5/7), so this stays trivially
// fakeable in unit tests (rule-testing rule 4) without `connectors/webhook`
// depending on `pg`'s types at all.
export interface PgConnection {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface PgPoolClient extends PgConnection {
  release(): void;
}

export interface PgPool {
  connect(): Promise<PgPoolClient>;
}
