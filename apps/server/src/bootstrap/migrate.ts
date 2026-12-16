// Phase 0 D5 (docs/plans/plan-phase-0.md §D5) — migration runner harness.
//
// Convention (locked, architecture rule 11): each module owns the migrations
// for the tables it owns, colocated with that module at
// packages/<dir>/src/adapters/postgres/migrations/*.sql. There is no central
// migration directory, and no module authors another module's migrations.
//
// This runner:
//   1. Applies the platform-bootstrap extension DDL first (seam K,
//      platform-bootstrap.ts) — against the single client/pool it is given.
//   2. Walks modules in the seam-L-derived dependency order
//      (migration-order.ts) and, for each, discovers that module's migration
//      files (glob over *.sql — a missing migrations directory means "zero
//      migrations for this module", not an error: every module has zero
//      migrations in Phase 0).
//   3. Applies any not-yet-applied file in filename order, tracked in a
//      schema_migrations table keyed by (module, filename) so re-running the
//      whole thing is a no-op for anything already applied.
//
// Zero migration files exist anywhere yet (no module owns a table in Phase
// 0), so this cannot be exercised end-to-end against real SQL today — see
// apps/server/src/__tests__/migrate.test.ts for the unit-level proof of the
// zero-file / idempotency / ordering behaviour using a fake pg client.
//
// apps/server/src/main.ts (a separate composition-root change, not owned by
// this task) is the intended call site for `runMigrations`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getOrderedModules, packageDirForModule } from "./migration-order.js";
import { runPlatformBootstrap, type PgClient } from "./platform-bootstrap.js";

export type { PgClient } from "./platform-bootstrap.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "../../../../");

const SCHEMA_MIGRATIONS_TABLE = "schema_migrations";

export interface DiscoveredMigration {
  module: string;
  filename: string;
  /** Absolute path to the migration's .sql file. */
  path: string;
}

/**
 * Discover a single module's migration files
 * (packages/<dir>/src/adapters/postgres/migrations/*.sql), sorted by
 * filename. Returns `[]` if the module has no migrations directory at all —
 * that is the expected state for every module in Phase 0, not an error.
 */
export function discoverModuleMigrations(moduleName: string): DiscoveredMigration[] {
  const migrationsDir = path.join(
    REPO_ROOT,
    packageDirForModule(moduleName),
    "src/adapters/postgres/migrations",
  );

  if (!existsSync(migrationsDir)) {
    return [];
  }

  return readdirSync(migrationsDir)
    .filter((filename) => filename.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => ({
      module: moduleName,
      filename,
      path: path.join(migrationsDir, filename),
    }));
}

async function ensureSchemaMigrationsTable(client: PgClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
      module TEXT NOT NULL,
      filename TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (module, filename)
    );
  `);
}

async function alreadyApplied(
  client: PgClient,
  moduleName: string,
  filename: string,
): Promise<boolean> {
  const { rows } = await client.query<{ applied: number }>(
    `SELECT 1 AS applied FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE module = $1 AND filename = $2`,
    [moduleName, filename],
  );
  return rows.length > 0;
}

async function recordApplied(
  client: PgClient,
  moduleName: string,
  filename: string,
): Promise<void> {
  await client.query(
    `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (module, filename) VALUES ($1, $2) ` +
      "ON CONFLICT (module, filename) DO NOTHING",
    [moduleName, filename],
  );
}

/**
 * Run the full Phase-0 migration bootstrap against a single pg client/pool:
 * platform-bootstrap extension DDL first (seam K), then every module's
 * migrations in the seam-L-derived dependency order, each applied at most
 * once (tracked in `schema_migrations`).
 *
 * Safe to call repeatedly — already-applied migrations are skipped, and the
 * platform-bootstrap statements are themselves idempotent.
 *
 * Each migration's DDL and its `schema_migrations` ledger row are applied in
 * ONE transaction (BEGIN before the file's SQL, COMMIT after `recordApplied`,
 * ROLLBACK on any error). Previously these were two independent statements —
 * a crash/dropped connection between them could leave the ledger claiming a
 * migration applied that never durably landed, or (found investigating a
 * real data-loss incident, 2026-09-07) the reverse: something outside this
 * function drops the migrated table later without touching the ledger, and
 * a subsequent run has no way to tell the two apart. The transaction alone
 * doesn't prevent an external DROP after the fact, but it does guarantee
 * THIS function's own apply-then-record step can never itself be the source
 * of a ledger/schema mismatch, and a failed migration is retried in full on
 * the next run rather than silently skipped (`alreadyApplied` only sees a
 * committed ledger row).
 */
export async function runMigrations(client: PgClient): Promise<void> {
  await runPlatformBootstrap(client);
  await ensureSchemaMigrationsTable(client);

  for (const moduleName of getOrderedModules()) {
    const migrations = discoverModuleMigrations(moduleName);

    for (const migration of migrations) {
      if (await alreadyApplied(client, migration.module, migration.filename)) {
        continue;
      }

      const sql = readFileSync(migration.path, "utf-8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await recordApplied(client, migration.module, migration.filename);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  }
}
