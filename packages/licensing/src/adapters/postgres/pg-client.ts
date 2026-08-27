// Minimal shape this adapter needs from a pg client/pool — just enough to
// run a parameterized SQL statement. Mirrors packages/tenancy's and
// packages/identity's own copies of this shape (and
// apps/server/src/bootstrap/platform-bootstrap.ts's `PgClient`) so this
// stays trivially fakeable in unit tests (rule-testing rule 4) without
// `licensing/` depending on `pg`'s types. Each module defines its own copy
// rather than importing another module's or the composition root's
// (architecture rule 5 — a package must never reach back into apps/server;
// architecture rule 7 — no reaching into another module's internals for a
// type that happens to look the same). licensing/ is a designed "true leaf"
// (spec-licensing.md), so it must not add a `pg` runtime dependency to its
// package.json either — this local type is how it stays that way while
// still being constructible from a real `pg.Pool`/`pg.Client` at the
// composition root, which satisfies this structurally.
export interface PgClient {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
