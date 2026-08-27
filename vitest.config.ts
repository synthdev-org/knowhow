import { defineConfig } from "vitest/config";

// Unit tests only. Integration tests (real Postgres container, etc.) AND the
// one system E2E (`*.e2e.test.ts` — see vitest.integration.config.ts's own
// comment) live in vitest.integration.config.ts and are excluded here — see
// docs/rules/rule-testing.md.
export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "tools/**/*.test.ts", "tools/**/*.test.mjs"],
    exclude: ["**/*.integration.test.ts", "**/*.e2e.test.ts", "**/node_modules/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
      exclude: ["**/*.test.ts", "**/*.integration.test.ts", "**/*.e2e.test.ts", "tools/**"],
    },
  },
});
