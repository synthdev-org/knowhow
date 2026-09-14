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

// A migration this dangerous to auto-apply (an irreversible DROP, the destination of a real
// pre-flight gate a human must run and confirm first — e.g. tools/contract-step-gate.ts for
// packages/accounts/src/adapters/postgres/migrations/0007_drop_accounts_oidc_tables.sql) can opt
// out of this runner's normal "apply unconditionally, in filename order" behavior by starting with
// this marker comment on its own line: `-- REQUIRES-CONFIRMATION-ENV: SOME_ENV_VAR_NAME`. Without
// that env var set to exactly "true", the migration is SKIPPED (not applied, not recorded, not
// thrown) — this runner still completes successfully and every other migration still applies
// normally, since a boot-time `runMigrations` call must never fail just because one deliberately
// gated migration isn't ready yet. Generic (matched by file content, not by module/filename), so
// any future similarly irreversible migration can reuse this same primitive rather than this
// runner growing a module-specific special case — this file stays the module-agnostic harness
// architecture rule 11's "convention (locked)" comment (above) already commits it to being.
const REQUIRES_CONFIRMATION_ENV_MARKER = /^--\s*REQUIRES-CONFIRMATION-ENV:\s*(\S+)\s*$/m;

/** Returns the required env var name if `sql` opts into the confirmation-gate marker above, else
 *  `null`. Exported for direct unit coverage of the parsing rule itself. */
export function requiredConfirmationEnvVar(sql: string): string | null {
  return sql.match(REQUIRES_CONFIRMATION_ENV_MARKER)?.[1] ?? null;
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

      const requiredEnvVar = requiredConfirmationEnvVar(sql);
      if (requiredEnvVar && process.env[requiredEnvVar] !== "true") {
        // Structured, operator-actionable — "structured log is the alerting hook", the same
        // pattern this deployment's other safety-critical scripts already use. Deliberately does
        // NOT throw: a boot-time runMigrations call must complete successfully and every other
        // migration must still apply, even while this one deliberately isn't ready yet.
        console.warn(
          JSON.stringify({
            ts: new Date().toISOString(),
            level: "warn",
            event: "migration_confirmation_gate_not_met",
            module: migration.module,
            filename: migration.filename,
            requiredEnvVar,
          }),
        );
        continue;
      }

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
