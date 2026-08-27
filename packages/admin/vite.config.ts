import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// packages/admin is a client-rendered SPA served by apps/server under
// `/admin` (docs/adr/0005-admin-webapp-package.md), so every built asset
// must resolve relative to that path. Vite emits `dist/` (NOT `out/`,
// which is a Next.js-ism from packages/marketing) — WP10's static server
// and bundleAssets entry both key off `dist`.
//
// The tailwindcss() plugin generates the utility classes @knowhow/ui's
// generated components (Button, Stack, …) reference — same wiring as
// packages/ui's Storybook (.storybook/main.ts) and packages/marketing's
// Next build. Without it, those components render with no styling at all.
export default defineConfig({
  base: "/admin/",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
  },
});
