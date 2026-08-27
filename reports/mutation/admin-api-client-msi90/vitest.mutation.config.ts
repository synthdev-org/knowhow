import { defineConfig } from "vitest/config";

// Scoped copy of the root vitest.mutation.config.ts, used ONLY by this
// directory's own stryker.conf.json (reports/mutation/admin-api-client-
// msi90/) — the shared root config is left untouched, per this run's "do
// not touch files outside the target file, its test files, and this
// directory" constraint.
//
// Differs from the root config because the target file
// (packages/admin/src/api/client.ts) is tested by packages/admin/src/api/
// client.test.tsx — packages/admin deliberately keeps its own tests on the
// `.test.tsx` extension and a jsdom environment, isolated from the root
// `packages/**/*.test.ts` glob (see packages/admin/vitest.config.ts's own
// header comment). The shared root vitest.mutation.config.ts only globs
// `*.test.ts`, so it never picks up client.test.tsx — this scoped config
// adds the `.tsx` glob and the jsdom/setup wiring packages/admin's own
// config uses, while keeping every other package's `*.test.ts` globs so a
// mutant that happens to also touch shared code stays fairly evaluated.
export default defineConfig({
  test: {
    environment: "jsdom",
    setupFiles: ["./packages/admin/src/test/setup.ts"],
    include: [
      "packages/**/*.test.ts",
      "packages/admin/src/**/*.test.tsx",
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
