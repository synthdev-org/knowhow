import { describe, expect, it } from "vitest";

import { matchesDefaultExclude } from "./default-exclude.js";

describe("matchesDefaultExclude", () => {
  it.each([
    "dist/index.js",
    "packages/a/dist/index.js",
    "web/.next/server/page.js",
    "node_modules/x/index.js",
    "services/api/vendor/lib.go",
    "src/types.d.ts",
    "src/app.js.map",
    "tsconfig.tsbuildinfo",
    "run/result.out",
    "deep/dir/server.LOG",
    "assets/logo.png",
    "rulesets/build/a.wasm",
    "lib/app.jar",
    "fonts/a.otf",
    "static/app.min.js",
    "uv.lock",
    "api/user.pb.go",
    "src/__snapshots__/a.snap",
    ".git/config",
    ".idea/workspace.xml",
    ".DS_Store",
    "docs/.DS_Store",
    ".env",
    "apps/api/.env.local",
    "certs/server.pem",
    "deploy/id_rsa",
    ".npmrc",
    "assets/photo.TIFF",
    "docs/report.xlsx",
    "web/.cache/x.json",
    "src/.gitkeep",
    "src/file.ts.orig",
    "pkg/native.dylib",
  ])("excludes %s", (path) => {
    expect(matchesDefaultExclude(path)).toBe(true);
  });

  it.each([
    "src/index.ts",
    "main.go",
    "sim/engine.py",
    "README.md",
    "doc/specs/spec-world.md",
    "config.toml",
    "data/glossary.json",
    "scripts/deploy.sh",
    "src/distance.ts", // "dist" prefix is not the dist/ directory
    "src/outline.md", // "out" prefix is not the out/ directory
    "src/layout.ts",
    ".env.example",
    "apps/api/.env.sample",
    "src/environment.ts",
    "docs/keyboard.md", // "key" in the name is not a *.key file
    "src/monkey.ts",
  ])("keeps %s", (path) => {
    expect(matchesDefaultExclude(path)).toBe(false);
  });
});
