// Phase 0 D5 (docs/plans/plan-phase-0.md §D5) — platform-bootstrap migration.
//
// Seam K (RESOLVED, docs/plans/plan-seams.md): "Composition-root
// platform-bootstrap migration owns extension DDL, applied to every instance
// ahead of module migrations; no rule-11 conflict." Ahead of every module's
// own migrations, the composition root applies instance-level extension DDL
// (pgvector, Apache AGE) against every connection pool/instance — the
// 'default' pool today, and later every per-tenant `db_target` instance
// (docs/specs/spec-tenancy.md). This is idempotent (`IF NOT EXISTS`) and safe
// to run even though the local compose Postgres init script (D4) already
// creates both extensions — this step is what makes a future non-compose /
// dedicated instance come up with the same extensions without a manual step.

/**
 * Minimal shape this module needs from a pg client/pool — just enough to run
 * a bare SQL statement. Deliberately not `pg`'s `Pool`/`Client` types
 * directly so this stays trivially fakeable in unit tests (rule-testing rule
 * 4: fakes/mocks only at ports).
 */
export interface PgClient {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

const PLATFORM_BOOTSTRAP_STATEMENTS = [
  "CREATE EXTENSION IF NOT EXISTS vector;",
  "CREATE EXTENSION IF NOT EXISTS age;",
] as const;

/**
 * Apply instance-level extension DDL (pgvector, Apache AGE) against a single
 * pg client/pool. Idempotent — safe to call on every boot, and safe to run
 * against an instance that already has both extensions installed.
 */
export async function runPlatformBootstrap(client: PgClient): Promise<void> {
  for (const statement of PLATFORM_BOOTSTRAP_STATEMENTS) {
    await client.query(statement);
  }
}
