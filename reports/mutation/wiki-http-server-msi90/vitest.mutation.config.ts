import path from "node:path";

import { defineConfig } from "vitest/config";

// Scoped copy of the root vitest.mutation.config.ts, used ONLY by this
// directory's own stryker.conf.json (reports/mutation/wiki-http-server-
// msi90/) — the shared root config is left untouched, per this run's "do
// not touch files outside the target file, its test files, and this
// directory" constraint. Identical to the root config in every respect
// except the added `resolve.alias` entry, which redirects the
// onnxruntime-node-loading `@xenova/transformers` package to a stub for
// this run only — see ./onnx-shim.stub.ts's own header comment for the
// full why.
export default defineConfig({
  resolve: {
    alias: {
      "@xenova/transformers": path.resolve(process.cwd(), "reports/mutation/wiki-http-server-msi90/onnx-shim.stub.ts"),
    },
  },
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
