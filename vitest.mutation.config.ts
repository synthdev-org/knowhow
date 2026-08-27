import { defineConfig } from "vitest/config";

// Ad hoc config for Stryker mutation-testing runs only (docs/plans/plan-msi.md MSI
// verification). Combines unit + integration + e2e test globs into one runner so a
// mutant in an adapter file (integration-covered per docs/rules/rule-testing.md) and
// a mutant in domain/app logic (unit-covered) both get a fair kill/survive verdict —
// vitest.config.ts and vitest.integration.config.ts are deliberately split for CI
// gate separation, not because a file's tests can only live in one of them.
export default defineConfig({
  test: {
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
