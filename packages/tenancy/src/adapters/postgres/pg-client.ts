// Minimal shape this adapter needs from a pg client/pool — just enough to
// run a parameterized SQL statement. Deliberately not `pg`'s `Pool`/`Client`
// type directly (mirrors apps/server/src/bootstrap/platform-bootstrap.ts's
// own `PgClient`), so this stays trivially fakeable in unit tests
// (rule-testing rule 4: fakes/mocks only at ports) without `tenancy/`
// depending on `pg`'s types at all. Each module defines its own copy of this
// shape rather than importing apps/server's — a package must never depend on
// the composition root (architecture rule 5 wires modules together, it does
// not let a module reach back into `apps/server`).
export interface PgClient {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

// A pool that can hand out ONE connection for a multi-statement transaction
// (`pg`'s `Pool` satisfies this structurally). Needed only by
// `provisionSoleTenant`: an advisory lock is per connection, so separate
// `pool.query` calls would take the lock on one connection and read on another.
export interface PgConnectable {
  connect(): Promise<PgClient & { release(): void }>;
}
