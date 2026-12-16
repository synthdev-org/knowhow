// vitest globalSetup for vitest.integration.config.ts and
// vitest.mutation.config.ts (docs/rules/rule-testing.md rule 10, added
// after a real data-loss incident, 2026-09-07): integration/e2e/mutation
// suites run REAL migrations and REAL DROP SCHEMA/TABLE teardown against
// whatever Postgres connection POSTGRES_* env vars resolve to. Locally
// those env vars come from the same Doppler `dev` config the `dev`
// recipe's containers use (justfile) — nothing at the test-runner level
// previously stopped a local test invocation from pointing at the real
// dogfood database and destroying real indexed data, which is exactly
// what happened.
//
// This is a hard, fail-loud backstop, not the actual fix — the actual fix
// is `just test-integration` pointing POSTGRES_DB at a dedicated
// `knowhow_test` database (docker/postgres-initdb/002-test-database.sql).
// This guard exists for every OTHER way these configs can be invoked (an
// ad hoc `stryker run` for a mutation-testing round, a future CI variant,
// a developer running `vitest` directly) that might not remember to
// override POSTGRES_DB — it refuses to let a single test file start
// rather than silently running real teardown against real data.
// An allowlist, not a list of names to refuse: "test" or "ci" must be a whole word
// of the name (knowhow_test, knowhow_ci), so no other real database gets through.
const TEST_DATABASE_NAME = /(^|[_-])(test|ci)($|[_-])/;

export default function setup(): void {
  const { POSTGRES_DB: database, POSTGRES_HOST, POSTGRES_USER, PGDATABASE, PGUSER } = process.env;
  // Unit-only runs set no connection settings. PGDATABASE/PGUSER count: `pg` falls back to them.
  if ([database, POSTGRES_HOST, POSTGRES_USER, PGDATABASE, PGUSER].every((value) => value === undefined)) {
    return;
  }
  if (!TEST_DATABASE_NAME.test(database ?? "")) {
    throw new Error(
      `REFUSING TO RUN: POSTGRES_DB ("${database ?? "unset"}") is not named as a test database. ` +
        "Integration/e2e/mutation tests run real migrations and real DROP SCHEMA/TABLE teardown, " +
        "which destroyed real indexed data once already (2026-09-07). Use `just test-integration`, " +
        'or set POSTGRES_DB to a disposable database whose name has "test" or "ci" as a word.',
    );
  }
}
