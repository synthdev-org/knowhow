// Minimal shape this module's bootstrapping-resolution adapters need from a
// pg client — just enough to run a parameterized SQL statement. Mirrors
// packages/identity/src/adapters/postgres/pg-client.ts's own copy of this
// shape so this stays trivially fakeable in unit tests (rule-testing rule 4)
// without `accounts/` depending on `pg`'s types. Each module defines its own
// copy rather than importing another module's or the composition root's
// (architecture rule 5 — a package must never reach back into apps/server;
// architecture rule 7 — no reaching into another module's internals for a
// type that happens to look the same).
export interface PgClient {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
