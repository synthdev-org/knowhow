// Minimal pool shapes this module's adapter needs (this module's own copy, architecture rules 5/7): acquire one
// connection, run parameterized statements on it, release it. Fakeable in unit tests without `pg` types.
export interface PgConnection {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface PgPoolClient extends PgConnection {
  release(): void;
}

export interface PgPool {
  connect(): Promise<PgPoolClient>;
}

/** The composition root's pool map keyed by `db_target`, with a required `'default'` entry (spec-tenancy.md decision 2). */
export type TenantPoolMap = { default: PgPool } & Record<string, PgPool>;
