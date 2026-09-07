import { defineConfig } from "vitest/config";

// Ad hoc config for Stryker mutation-testing runs only (docs/plans/plan-msi.md MSI
// verification). Combines unit + integration + e2e test globs into one runner so a
// mutant in an adapter file (integration-covered per docs/rules/rule-testing.md) and
// a mutant in domain/app logic (unit-covered) both get a fair kill/survive verdict —
// vitest.config.ts and vitest.integration.config.ts are deliberately split for CI
// gate separation, not because a file's tests can only live in one of them.
export default defineConfig({
  test: {
    // Fail loudly before any suite starts if POSTGRES_DB resolves to the
    // real dogfood/dev database (docs/rules/rule-testing.md rule 10,
    // 2026-09-07 incident) — see tools/assert-safe-test-postgres.ts's own
    // header comment for the full story. Mutation runs are the highest-risk
    // invocation of this config: many mutants, each running the full
    // integration/e2e suite, unattended.
    globalSetup: ["./tools/assert-safe-test-postgres.ts"],
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "**/*.integration.test.ts",
      "**/*.e2e.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/.stryker-tmp*/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
