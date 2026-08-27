import path from "node:path";
import { fileURLToPath } from "node:url";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const dirname = path.dirname(fileURLToPath(import.meta.url));

// Runs every story as a real test, executing each story's `play` function
// (interaction assertions) in an actual browser via Playwright/Chromium.
// This is the storybook check `docs/rules/rule-testing.md`'s pyramid doesn't
// otherwise cover — packages/ui has no domain logic to unit test (ADR 0003),
// so its component behavior lives entirely in these story interaction tests.
// Story discovery comes from .storybook/main.ts's `stories` glob, not a
// vitest `test.include` here — the addon-vitest plugin owns that.
export default defineConfig({
  plugins: [storybookTest({ configDir: path.join(dirname, ".storybook") })],
  test: {
    name: "storybook",
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
