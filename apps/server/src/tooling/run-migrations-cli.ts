// CI gap-fix (plan-compliance review of docs/plans/plan-phase-1.md, finding
// against ".github/workflows/ci.yml" — "the tenant_id/FORCE-RLS schema-lint
// green"): a CI step that actually invokes the composition root's real
// migration runner (`../bootstrap/migrate.ts`'s `runMigrations`) against the
// compose Postgres, so Gate 6 (`lint:schema`) inspects the real,
// fully-migrated Phase 1 schema instead of an empty database.
//
// Why this exists: each module's own integration suite creates and drops its
// own schema/tables in beforeAll/afterAll (see e.g.
// packages/identity/src/adapters/postgres/identity-resolution.integration.test.ts's
// own comment acknowledging `runMigrations` "is not invoked anywhere in this
// repo's CI job today"). By the time schema-lint ran in the real CI sequence,
// every integration suite had already torn its own schema back down, so
// schema-lint saw zero tenant_id tables and passed trivially regardless of
// whether the real migrations were correct — a gate that could never catch a
// regression (e.g. a future migration that forgets FORCE ROW LEVEL SECURITY).
//
// This script applies the actual shipped migrations via `runMigrations` —
// the function the composition root (`main.ts`) calls (minus the SSO plugin's
// migrations, which only server boot applies), not a hand-copied
// duplicate — as its own CI step between the integration-test
// gate and the schema-lint gate.
//
// Standalone script, run via `tsx` (root script "migrate:apply" points here).
// Not part of any package's importable barrel — architecture rule 14 governs
// module public surfaces, not one-off CI tooling scripts like this one (same
// judgment call as ../tooling/lint-schema-rls.ts).
//
// Requires the `postgres` compose service to be up, and uses the same
// POSTGRES_HOST/PORT/DB/USER/PASSWORD env vars `lint-schema-rls.ts` uses.

import { Client } from "pg";

import { runMigrations } from "../bootstrap/migrate.js";

const POSTGRES_HOST = process.env.POSTGRES_HOST ?? "localhost";
const POSTGRES_PORT = process.env.POSTGRES_PORT ?? "5432";
const POSTGRES_DB = process.env.POSTGRES_DB;
const POSTGRES_USER = process.env.POSTGRES_USER;
const POSTGRES_PASSWORD = process.env.POSTGRES_PASSWORD;

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve this type, which makes the union collapse to any
async function connect(database: string, user: string): Promise<Client | undefined> {
  const client = new Client({
    host: POSTGRES_HOST,
    port: Number(POSTGRES_PORT),
    database,
    user,
    password: POSTGRES_PASSWORD,
    // Fail fast rather than hang if the postgres service isn't reachable
    // (wrong host/port, container not up yet, network partition, etc).
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    return client;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `migrate:apply: could not connect to Postgres at ${POSTGRES_HOST}:${POSTGRES_PORT}/${database} — ${message}`,
    );
    return undefined;
  }
}

async function main(): Promise<number> {
  if (!POSTGRES_DB || !POSTGRES_USER) {
    console.error(
      "migrate:apply: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER " +
        "(POSTGRES_HOST defaults to 'localhost', POSTGRES_PORT defaults to 5432, " +
        "POSTGRES_PASSWORD may be empty depending on server auth config).",
    );
    return 1;
  }

  const client = await connect(POSTGRES_DB, POSTGRES_USER);
  if (!client) return 1;

  try {
    // Same runMigrations main.ts calls, but WITHOUT the SSO plugin's
    // migrations: this CLI never loads the plugin (KNOWHOW_SSO_PLUGIN); only
    // server boot applies those. Applies the platform-bootstrap extension DDL,
    // then every core module's migrations in dependency order, each at most
    // once (schema_migrations tracking).
    if (process.env.KNOWHOW_SSO_PLUGIN) {
      console.log(
        "migrate:apply: KNOWHOW_SSO_PLUGIN is set; SSO plugin migrations are applied at server boot, not by this command.",
      );
    }
    await runMigrations(client);
    console.log("migrate:apply: all module migrations applied successfully.");
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`migrate:apply: migration run failed — ${message}`);
    return 1;
  } finally {
    await client.end().catch(() => {
      // best-effort close; a failure here shouldn't mask the real exit code
    });
  }
}

try {
  process.exit(await main());
} catch (err) {
  console.error("migrate:apply: unexpected failure", err);
  process.exit(1);
}
