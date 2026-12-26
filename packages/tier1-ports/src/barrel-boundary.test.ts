// Package-local enforcement of architecture rule 14 ("a module's importable surface is exactly
// its declared exports — no deep imports") for @knowhow/tier1-ports specifically.
//
// tier1-ports is a non-module leaf (packages/crypto/, packages/net-guards/ precedent) and is
// deliberately NOT listed in tools/module-graph.json, so it falls outside lint:boundary's
// dependency-cruiser rules entirely (see tools/boundary-lint-rules.cjs's "No-deep-import rules"
// comment — those rules are generated only for graph modules). Since tier1-ports is also the one
// package meant to be published to the public npm registry (spec-tier1-sso-extraction-port.md),
// its barrel (src/index.ts) is the only supported entry point for every consumer, in-repo or
// external — this test is the actual, honest check for that boundary, mirroring
// knowhow-axi/src/domain/no-adapter-imports.test.ts's "scan real source, prove the check isn't
// vacuous with a fixture" shape.
//
// Scans every real .ts/.tsx file under packages/, apps/, and tools/ (excluding node_modules,
// dist, and tier1-ports' own src/ — a package may always import its own files) for an import
// that reaches past @knowhow/tier1-ports' package-specifier barrel or a relative path into
// tier1-ports/src/<anything other than index>. tools/ is included (2026-09-10 code-review fix)
// because plan-knowhow-phase-3.md's Phase 4 cutover/rollback scripts import from
// @knowhow/tier1-ports the same as any packages/ or apps/ consumer.
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);

// packages/tier1-ports/src -> repo root
const REPO_ROOT = path.resolve(__dirname, "../../..");
const OWN_PACKAGE_SRC = __dirname;

const FORBIDDEN_IMPORT_PATTERNS: RegExp[] = [
  // Deep import via the package specifier, e.g. "@knowhow/tier1-ports/sso-provider" or
  // "@knowhow/tier1-ports/src/sso-provider.js" — anything past the bare specifier itself.
  /from\s+["']@knowhow\/tier1-ports\/[^"']+["']/,
  /import\s*\(\s*["']@knowhow\/tier1-ports\/[^"']+["']/,
  // Deep import via a relative/absolute filesystem path reaching directly into
  // tier1-ports/src/ instead of resolving through the package specifier.
  /from\s+["'][^"']*tier1-ports\/src\/[^"']+["']/,
  /import\s*\(\s*["'][^"']*tier1-ports\/src\/[^"']+["']/,
];

function findForbiddenImport(source: string): RegExp | undefined {
  return FORBIDDEN_IMPORT_PATTERNS.find((pattern) => pattern.test(source));
}

const SKIP_DIR_NAMES = new Set(["node_modules", "dist", ".git"]);

function listTsFilesRecursive(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP_DIR_NAMES.has(entry.name)) return [];
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return listTsFilesRecursive(fullPath);
    }
    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [fullPath] : [];
  });
}

describe("nothing outside tier1-ports/src/ imports past the package's index.ts barrel", () => {
  it("finds no forbidden deep import into @knowhow/tier1-ports across packages/ and apps/", () => {
    const searchRoots = ["packages", "apps", "tools"].map((dir) => path.join(REPO_ROOT, dir));
    const files = searchRoots
      .flatMap((root) => listTsFilesRecursive(root))
      .filter((file) => file !== __filename)
      .filter((file) => !file.startsWith(OWN_PACKAGE_SRC));
    expect(files.length).toBeGreaterThan(0);

    const offenders = files
      .map((file) => ({ file, source: readFileSync(file, "utf8") }))
      .filter(({ source }) => findForbiddenImport(source) !== undefined)
      .map(({ file }) => file);

    expect(offenders).toEqual([]);
  });

  it("the check actually fails a file that deep-imports @knowhow/tier1-ports/sso-provider (not a vacuous pass)", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "tier1-ports-barrel-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "consumer.ts");
      writeFileSync(
        fixtureFile,
        [
          'import type { SsoPlugin } from "@knowhow/tier1-ports/sso-provider.js";',
          "",
          "export type Bad = SsoPlugin;",
          "",
        ].join("\n"),
      );

      const source = readFileSync(fixtureFile, "utf8");

      expect(findForbiddenImport(source)).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the check actually fails a file that reaches into tier1-ports/src/ via a relative path", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "tier1-ports-barrel-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "consumer.ts");
      writeFileSync(
        fixtureFile,
        [
          'import type { SsoPlugin } from "../../tier1-ports/src/sso-provider.js";',
          "",
          "export type Bad = SsoPlugin;",
          "",
        ].join("\n"),
      );

      const source = readFileSync(fixtureFile, "utf8");

      expect(findForbiddenImport(source)).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the check actually fails a dynamic import() that deep-imports the package specifier, not just a static from-import", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "tier1-ports-barrel-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "consumer.ts");
      writeFileSync(
        fixtureFile,
        [
          "export async function lazyLoad() {",
          '  const mod = await import("@knowhow/tier1-ports/sso-provider.js");',
          "  return mod;",
          "}",
          "",
        ].join("\n"),
      );

      const source = readFileSync(fixtureFile, "utf8");

      expect(findForbiddenImport(source)).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not flag a legitimate barrel import via the package specifier", () => {
    const source = 'import type { SsoPlugin } from "@knowhow/tier1-ports";\n';

    expect(findForbiddenImport(source)).toBeUndefined();
  });

  it("does not flag the package's own internal same-directory import", () => {
    const source = 'export type * from "./sso-provider.js";\n';

    expect(findForbiddenImport(source)).toBeUndefined();
  });
});

import { SSO_PLUGIN_API_VERSION } from "./index.js";

describe("plugin API version", () => {
  it("is 1", () => {
    expect(SSO_PLUGIN_API_VERSION).toBe(1);
  });
});
