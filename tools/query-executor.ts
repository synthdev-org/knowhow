// Shared `pg.Pool`-compatible query shape used by this directory's Postgres-reading
// ops scripts (tools/cutover-tier1-sso.ts, tools/contract-step-gate.ts) — previously
// hand-rolled identically in both files, with a third, looser variant
// (`query<T = unknown>`) independently reimplemented — and left unused — in
// tools/rollback-orphan-tenant-check.ts (code-review finding, fixed 2026-09-10; same
// drift pattern architecture.md's "Documented exceptions" precedent for
// lazy-load/framing/cursor-codec warns about).
export interface QueryExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}
