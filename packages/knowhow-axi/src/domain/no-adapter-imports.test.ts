// The real enforcement mechanism for architecture rule 2/3's "domain must
// not depend on adapters/vendor SDKs" boundary within this package
// (docs/plans/plan-deliver-axi-cli.md Phase 1 step 15 — `lint:boundary`
// doesn't cover `knowhow-axi` at all per step 9's correction, so this
// package-local static-import test is the actual, honest check). Reads
// every `.ts` file under `src/domain/` and asserts none imports from
// `../adapters/` or directly from `@modelcontextprotocol/sdk`/
// `@toon-format/toon`.
//
// This file itself is excluded from the scan: its own source necessarily
// contains those forbidden import strings as fixture text (below), which
// would otherwise make the "real" assertion flag itself as an offender.
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);

const FORBIDDEN_IMPORT_PATTERNS: RegExp[] = [
  /from\s+["']\.\.\/adapters\//,
  /from\s+["']@modelcontextprotocol\/sdk/,
  /from\s+["']@toon-format\/toon["']/,
  // Dynamic `import(...)` is a live vendor-SDK/adapter boundary crossing
  // just as much as a static `from "..."` — a domain/ file lazy-loading
  // `../adapters/...` off a fast path would otherwise pass this test while
  // still violating architecture rule 2 (code-review finding).
  /import\s*\(\s*["']\.\.\/adapters\//,
  /import\s*\(\s*["']@modelcontextprotocol\/sdk/,
  /import\s*\(\s*["']@toon-format\/toon["']/,
];

function findForbiddenImport(source: string): RegExp | undefined {
  return FORBIDDEN_IMPORT_PATTERNS.find((pattern) => pattern.test(source));
}

function listTsFilesRecursive(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return listTsFilesRecursive(fullPath);
    }
    return entry.name.endsWith(".ts") ? [fullPath] : [];
  });
}

describe("domain/ never imports adapters/ or a vendor SDK directly", () => {
  it("finds no forbidden import across every real file under src/domain/", () => {
    const files = listTsFilesRecursive(__dirname).filter((file) => file !== __filename);
    expect(files.length).toBeGreaterThan(0);

    const offenders = files
      .map((file) => ({ file, source: readFileSync(file, "utf8") }))
      .filter(({ source }) => findForbiddenImport(source) !== undefined)
      .map(({ file }) => file);

    expect(offenders).toEqual([]);
  });

  it("the check actually fails a domain/-shaped file that imports from ../adapters/ (not a vacuous pass)", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "no-adapter-imports-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "broken-domain-file.ts");
      writeFileSync(
        fixtureFile,
        [
          'import { createMcpClient } from "../adapters/mcp-client.js";',
          "",
          "export const bad = createMcpClient;",
          "",
        ].join("\n"),
      );

      const source = readFileSync(fixtureFile, "utf8");

      expect(findForbiddenImport(source)).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the check actually fails a domain/-shaped file that imports @modelcontextprotocol/sdk directly", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "no-adapter-imports-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "broken-domain-file.ts");
      writeFileSync(
        fixtureFile,
        ['import { Client } from "@modelcontextprotocol/sdk/client/index.js";', "", "export const bad = Client;", ""].join(
          "\n",
        ),
      );

      const source = readFileSync(fixtureFile, "utf8");

      expect(findForbiddenImport(source)).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the check actually fails a domain/-shaped file that imports @toon-format/toon directly", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "no-adapter-imports-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "broken-domain-file.ts");
      writeFileSync(
        fixtureFile,
        ['import { encode } from "@toon-format/toon";', "", "export const bad = encode;", ""].join("\n"),
      );

      const source = readFileSync(fixtureFile, "utf8");

      expect(findForbiddenImport(source)).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the check actually fails a domain/-shaped file that dynamically import()s ../adapters/, not just a static from-import", () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "no-adapter-imports-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "broken-domain-file.ts");
      writeFileSync(
        fixtureFile,
        [
          "export async function lazyLoad() {",
          '  const { createMcpClient } = await import("../adapters/mcp-client.js");',
          "  return createMcpClient;",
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

  it("does not flag a legitimate same-layer import", () => {
    const source = 'import { exitCodeFor } from "./exit-codes.js";\n';

    expect(findForbiddenImport(source)).toBeUndefined();
  });
});
