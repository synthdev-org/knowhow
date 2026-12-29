import { defineConfig } from "vitest/config";

// Integration tests — real dependencies (e.g. a real Postgres container),
// never mocks, per docs/rules/rule-testing.md rule 7. Generous timeout since
// these spin up real infrastructure.
//
// Also includes `**/*.e2e.test.ts` (docs/plans/plan-phase-3.md's Milestone
// M1 walking-skeleton test is the first file to use this suffix). JUDGMENT
// CALL (this repo has no separate E2E vitest config yet): an E2E test here
// needs the EXACT same real-infra setup as an integration test (real
// Postgres + pgvector, the same generous timeouts) — rule-testing.md's
// "E2E" vs. "integration" distinction is about which entry point and how
// many layers are exercised together, not about which test runner config
// executes it. Rather than stand up a whole separate `vitest.e2e.config.ts`
// for exactly one file, the E2E suite rides this same runner but is named
// distinctly (`*.e2e.test.ts`, never `*.integration.test.ts`) so it stays
// separately greppable/countable against the phase's "exactly one new E2E"
// budget (plan-high-level.md "Testing gates") without duplicating config.
export default defineConfig({
  test: {
    // Fail loudly before any suite starts unless POSTGRES_DB names a test
    // database (docs/rules/rule-testing.md rule 10,
    // 2026-09-07 incident) — see tools/assert-safe-test-postgres.ts's own
    // header comment for the full story.
    globalSetup: ["./tools/assert-safe-test-postgres.ts"],
    include: ["**/*.integration.test.ts", "**/*.e2e.test.ts"],
    // `**/.stryker-tmp*/**` (a glob-star SUFFIX on the directory name, not
    // `**/.stryker-tmp/**` — fixed 2026-08-06 final verification pass): a
    // real Stryker mutation-testing run names its scratch sandbox
    // `.stryker-tmp-<label>` (observed directly: a leftover
    // `.stryker-tmp-webhook-connector-fix-handlers/sandbox-.../` directory
    // from an earlier mutation run in this same environment caused this
    // suite to ALSO collect and re-run every apps/server E2E file — and, had
    // it not been cleaned up, would have collected them out of a stale,
    // frozen source snapshot forever after). The literal `.stryker-tmp/**`
    // pattern this exclude list previously had never matches that real
    // directory name, so it was never actually excluding anything — the same
    // `.stryker-tmp*` glob-star .gitignore already uses (see its own "scratch
    // sandboxes only" comment) is what belongs here too, just as a vitest
    // exclude pattern instead of a gitignore one.
    // `**/.claude/**`: agent worktrees hold full repo copies whose test files would otherwise be collected and run again.
    exclude: ["**/node_modules/**", "**/.stryker-tmp*/**", "**/.claude/**"],
    testTimeout: 30_000,
    // Bumped from 30_000 to 120_000 (2026-08-06 final verification pass) —
    // defensive headroom only. The ACTUAL root cause of a reproducible
    // "relation ... already exists" cascade found this same pass (bisected
    // down to a minimal two-file repro) was NOT a timeout at all: several
    // apps/server E2E/integration suites' `afterAll` cleanup enumerates
    // public-schema tables to drop by hand, and `fact_conflicts` (added by
    // spec-reconciliation.md's migration 0012) was never added to nine of
    // those lists — `DROP TABLE fact_context CASCADE` only cascades to the
    // FOREIGN KEY *constraint* `fact_conflicts` holds on `fact_context`, not
    // to the `fact_conflicts` TABLE itself, so it survived every one of
    // those suites' teardown, and the NEXT suite's `CREATE TABLE
    // fact_conflicts` (via `runMigrations`) collided with the orphan. Fixed
    // at the source (each affected file's own `DROP TABLE` list now
    // includes `fact_conflicts`), not here — this timeout bump is kept as
    // ordinary "generous timeout for real infrastructure" slack (this
    // file's own opening comment), not a fix for that bug.
    hookTimeout: 120_000,
    // Several suites in this repo (indexing-exit-demonstration, this
    // phase's m1-walking-skeleton E2E, identity's own adapter suite) all
    // call the REAL, TRACKED composition-root `runMigrations` against the
    // SAME shared compose/CI Postgres instance in their own `beforeAll` —
    // identity-resolution.integration.test.ts's own header comment already
    // documents this explicitly ("this suite's ordering relative to those
    // callers now matters"). Vitest's default file parallelism runs test
    // files concurrently in separate workers, which races two full
    // migration runs against the same database (observed directly: "relation
    // ... already exists" / a role dropped by one suite's teardown while
    // another suite's teardown is mid-flight). Forcing sequential file
    // execution is the correct fix — these suites are explicitly
    // order-dependent by design (each does its own defensive
    // `DROP SCHEMA ...` reset), not merely flaky by accident (rule-testing
    // rule 5 — flakiness must be fixed, not tolerated).
    fileParallelism: false,
  },
});
