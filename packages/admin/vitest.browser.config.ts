import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

// Layout assertions (`*.browser.tsx`) need real CSS and a real box model;
// jsdom has neither, so they run in Chromium, like packages/ui's stories.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: Object.fromEntries(
      ["@knowhow/connectors-webhook", "@knowhow/wiki"].map((name) => [name, fileURLToPath(new URL("./src/test/server-package-stub.ts", import.meta.url))]),
    ),
  },
  test: {
    include: ["src/**/*.browser.tsx"],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
