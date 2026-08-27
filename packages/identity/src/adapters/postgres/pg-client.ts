// Minimal shape this adapter needs from a pg client/pool — just enough to
// run a parameterized SQL statement. Mirrors packages/tenancy's own copy of
// this shape (and apps/server/src/bootstrap/platform-bootstrap.ts's
// `PgClient`) so this stays trivially fakeable in unit tests (rule-testing
// rule 4) without `identity/` depending on `pg`'s types. Each module defines
// its own copy rather than importing another module's or the composition
// root's (architecture rule 5 — a package must never reach back into
// apps/server; architecture rule 7 — no reaching into another module's
// internals for a type that happens to look the same).
export interface PgClient {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
