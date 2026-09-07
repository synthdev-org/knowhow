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
const REAL_DOGFOOD_DATABASE_NAME = "knowhow";

export default function setup(): void {
  const database = process.env.POSTGRES_DB;
  if (database === REAL_DOGFOOD_DATABASE_NAME) {
    throw new Error(
      "REFUSING TO RUN: POSTGRES_DB is set to the real dogfood/dev database " +
        `("${REAL_DOGFOOD_DATABASE_NAME}"). Integration/e2e/mutation tests run real ` +
        "migrations and real DROP SCHEMA/TABLE teardown — pointing them at the dev " +
        "database can destroy real indexed data (this happened once already, " +
        "2026-09-07). Use `just test-integration` (points POSTGRES_DB at a dedicated " +
        `"knowhow_test" database), or set POSTGRES_DB to anything other than ` +
        `"${REAL_DOGFOOD_DATABASE_NAME}" yourself before running these tests directly ` +
        "(e.g. an ad hoc mutation-testing invocation).",
    );
  }
}
