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

export interface ExtraMigrationModule {
  /** Ledger module name, e.g. "enterprise-sso". */
  module: string;
  migrations: readonly { name: string; sql: string }[];
}

async function applyOnce(client: PgClient, moduleName: string, filename: string, readSql: () => string): Promise<void> {
  if (await alreadyApplied(client, moduleName, filename)) {
    return;
  }
  const sql = readSql();
  await client.query("BEGIN");
  try {
    await client.query(sql);
    await recordApplied(client, moduleName, filename);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/**
 * Run the full migration bootstrap against a single pg client/pool: platform-bootstrap extension DDL first (seam K),
 * then every module's migrations in the seam-L-derived dependency order, each applied at most once (tracked in
 * `schema_migrations`). Safe to call repeatedly.
 *
 * Each migration's DDL and its ledger row are applied in ONE transaction (ROLLBACK on error), so this function can
 * never itself cause a ledger/schema mismatch and a failed migration is retried in full on the next run.
 *
 * `extraModules` (an operator-installed plugin's migrations, supplied as data) run after every open module, on the
 * same ledger. They may reference tables the open modules own (tenancy.tenant, accounts.user), hence last.
 */
export async function runMigrations(client: PgClient, extraModules: readonly ExtraMigrationModule[] = []): Promise<void> {
  await runPlatformBootstrap(client);
  await ensureSchemaMigrationsTable(client);

  for (const moduleName of getOrderedModules()) {
    for (const migration of discoverModuleMigrations(moduleName)) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- path comes from discoverModuleMigrations (directory listing of our own migration dirs)
      await applyOnce(client, migration.module, migration.filename, () => readFileSync(migration.path, "utf-8"));
    }
  }

  for (const extra of extraModules) {
    for (const migration of extra.migrations) {
      await applyOnce(client, extra.module, migration.name, () => migration.sql);
    }
  }
}
