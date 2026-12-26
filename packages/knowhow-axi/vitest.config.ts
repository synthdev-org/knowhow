import { defineConfig, configDefaults } from "vitest/config";

// `tsc` emits *.test.js into the git-ignored dist/; without this, a bare
// `vitest run` in this package also runs those stale compiled copies.
export default defineConfig({ test: { exclude: [...configDefaults.exclude, "dist/**"] } });
