import { defineConfig } from "vitest/config";

// packages/admin's OWN vitest config — deliberately separate from the root
// vitest.config.ts (docs/plans/plan-management-plane.md WP7), which stays
// node-env only and must never change for this package to exist. Tests
// here are `.tsx` specifically so the root `packages/**/*.test.ts` glob
// never collects them, keeping the DOM/jsdom tooling confined to this
// package.
export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.tsx"],
    setupFiles: ["./src/test/setup.ts"],
  },
});
