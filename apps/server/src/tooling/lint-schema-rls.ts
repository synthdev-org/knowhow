// D7 — RLS schema-lint check (docs/plans/plan-phase-0.md §D7, docs/specs/spec-tenancy.md decision 1)
//
// Invariant under test: every table carrying a `tenant_id` column must have
// `FORCE ROW LEVEL SECURITY` set. An *enabled-but-not-forced* policy is a silent
// no-op for the role that owns the table (the common case for an app's own DB
// role), so "the policy exists" is not sufficient — only FORCE closes the gap.
//
// Phase 0 state: zero `tenant_id` tables exist anywhere in the schema, so this
// check passes trivially. It still runs in CI (see root package.json's
// "lint:schema" script) so the check cannot be silently forgotten once the
// first tenant-scoped table lands in Phase 1.
//
// Mechanism: live-catalog introspection, not a static SQL-file parse — the
// catalog is the actual runtime source of truth for relforcerowsecurity, and
// a static parse of migration files could miss tables created/altered via any
// path other than the migrations we happen to scan (spec-tenancy.md decision 1;
// plan-phase-0.md D7 explicitly prefers this over static parsing).
//
// Standalone script, run via `tsx` (root script "lint:schema" points here).
// Not part of any package's importable barrel — architecture rule 14 governs
// module public surfaces, not one-off CI tooling scripts like this one.

import { Client } from "pg";

const POSTGRES_HOST = process.env.POSTGRES_HOST ?? "localhost";
const POSTGRES_PORT = process.env.POSTGRES_PORT ?? "5432";
const POSTGRES_DB = process.env.POSTGRES_DB;
const POSTGRES_USER = process.env.POSTGRES_USER;
const POSTGRES_PASSWORD = process.env.POSTGRES_PASSWORD;

// Every ordinary table with a live (non-dropped) `tenant_id` column, joined
// straight to pg_class for its own relforcerowsecurity flag — avoids the
// extra name-based join information_schema.columns would need back to
// pg_class, and reads directly off the catalog columns that matter here.
// - a.attnum > 0 / not a.attisdropped: skip system columns and dropped columns
//   (a dropped column's pg_attribute row is retained with a mangled name, but
//   attisdropped/attname guard against ever matching it as "tenant_id").
// - c.relkind = 'r': ordinary tables only (skip views, indexes, sequences,
//   foreign tables, etc. — RLS/FORCE only applies to tables).
// - schema exclusion: skip Postgres' own catalogs, not user schemas.
const OFFENDING_TABLES_QUERY = `
  select
    n.nspname as schema_name,
    c.relname as table_name
  from pg_catalog.pg_attribute a
  join pg_catalog.pg_class c on c.oid = a.attrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where a.attname = 'tenant_id'
    and a.attnum > 0
    and not a.attisdropped
    and c.relkind = 'r'
    and n.nspname not in ('pg_catalog', 'information_schema')
    and c.relforcerowsecurity is not true
  order by schema_name, table_name;
`;

interface OffendingTableRow {
  schema_name: string;
  table_name: string;
}

async function main(): Promise<number> {
  if (!POSTGRES_DB || !POSTGRES_USER) {
    console.error(
      "lint:schema: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER " +
        "(POSTGRES_HOST defaults to 'localhost', POSTGRES_PORT defaults to 5432, " +
        "POSTGRES_PASSWORD may be empty depending on server auth config).",
    );
    return 1;
  }

  const client = new Client({
    host: POSTGRES_HOST,
    port: Number(POSTGRES_PORT),
    database: POSTGRES_DB,
    user: POSTGRES_USER,
    password: POSTGRES_PASSWORD,
    // Fail fast rather than hang if the postgres service isn't reachable
    // (wrong host/port, container not up yet, network partition, etc).
    connectionTimeoutMillis: 5000,
  });

  try {
    await client.connect();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `lint:schema: could not connect to Postgres at ${POSTGRES_HOST}:${POSTGRES_PORT}/${POSTGRES_DB} — ${message}`,
    );
    return 1;
  }

  try {
    const { rows } = await client.query<OffendingTableRow>(OFFENDING_TABLES_QUERY);

    if (rows.length === 0) {
      console.log(
        "lint:schema: 0 tenant_id tables found / check passed (every tenant_id table, if any, has FORCE ROW LEVEL SECURITY).",
      );
      return 0;
    }

    console.error(
      `lint:schema: ${rows.length} table(s) with a tenant_id column are missing FORCE ROW LEVEL SECURITY:`,
    );
    for (const row of rows) {
      console.error(`  - ${row.schema_name}.${row.table_name}`);
    }
    console.error(
      "Fix: ALTER TABLE <schema>.<table> ENABLE ROW LEVEL SECURITY; ALTER TABLE <schema>.<table> FORCE ROW LEVEL SECURITY;",
    );
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`lint:schema: query against the catalog failed — ${message}`);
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
  console.error("lint:schema: unexpected failure", err);
  process.exit(1);
}
