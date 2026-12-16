import { describe, expect, it } from "vitest";

import { matchesDefaultExclude, matchesSecretExclude } from "./default-exclude.js";

describe("matchesDefaultExclude", () => {
  it.each([
    "dist/index.js",
    "packages/a/dist/index.js",
    "web/.next/server/page.js",
    "node_modules/x/index.js",
    "src/app.js.map",
    "tsconfig.tsbuildinfo",
    "deep/dir/server.LOG",
    "assets/logo.png",
    "assets/icon.svg",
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
    "services/api/vendor/lib.go", // may be hand-written source
    "src/types.d.ts",
    "bin/deploy.sh",
    "build/tasks.ts",
    "src/foo.generated.ts",
    "src/environment.ts",
    "docs/keyboard.md", // "key" in the name is not a *.key file
    "src/monkey.ts",
  ])("keeps %s", (path) => {
    expect(matchesDefaultExclude(path)).toBe(false);
  });
});

describe("matchesSecretExclude", () => {
  it.each([".env", "apps/api/.env.local", "certs/server.pem", "deploy/id_rsa", ".npmrc", "infra/terraform.tfstate", "infra/prod.tfvars", ".envrc", "keys/auth.p8", "web/.htpasswd", "home/.pgpass", "k8s/kubeconfig", "gcp/service-account-prod.json", "config/secrets.yaml", "infra/terraform.tfstate.backup", "ops/DEPLOY.PEM"])(
    "excludes %s",
    (path) => expect(matchesSecretExclude(path)).toBe(true),
  );
  it.each([".env.example", ".env.local.example", "apps/api/.env.sample", "src/environment.ts", "src/index.ts"])("keeps %s", (path) =>
    expect(matchesSecretExclude(path)).toBe(false),
  );
});
