// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for
// TypeScriptCrossFileResolver — per docs/plans/plan-code-ast-analysis.md's Phase 4 "Tests"
// subsection. Uses the REAL `TreeSitterCodeParser` (same real-WASM-grammar judgment call
// tree-sitter-code-parser.test.ts already makes — every .wasm file ships inside its npm
// package, so this stays fast/deterministic/offline) against a small in-memory `repoFiles`
// listing, exercising ONLY this resolver's own port contract — `resolve-cross-file-edges.ts`'s
// orchestration (cursor filtering, per-language/per-file isolation, worker dispatch) is a later
// phase's job and out of scope here.

import { beforeAll, describe, expect, it } from "vitest";

import { TypeScriptCrossFileResolver } from "../typescript-cross-file-resolver.js";
import type { UnresolvedImport } from "../../domain/ports.js";

const REPO = "acme/repo";
const BRANCH = "main";

function sourceId(path: string): string {
  return `${REPO}:${BRANCH}:${path}`;
}

function qualifiedName(path: string, symbolPath: string): string {
  return `${sourceId(path)}#${symbolPath}`;
}

describe("TypeScriptCrossFileResolver", () => {
  let resolver: TypeScriptCrossFileResolver;

  beforeAll(async () => {
    resolver = new TypeScriptCrossFileResolver();
    await resolver.preload();
  });

  describe("supports()", () => {
    it("returns true for typescript and javascript", async () => {
      expect(resolver.supports("typescript")).toBe(true);
      expect(resolver.supports("javascript")).toBe(true);
    });

    it("returns false for a language this resolver doesn't handle", async () => {
      expect(resolver.supports("php")).toBe(false);
      expect(resolver.supports("go")).toBe(false);
    });

    // Tier boundary test (docs/plans/plan-code-ast-analysis.md Phase 6): every Tier 2 language
    // must NEVER be registered with any CrossFileResolver, structurally — there is no Ruby (or
    // other Tier 2) adapter file anywhere in this directory, so `supports()` returning `false`
    // here is a property of every existing resolver by construction, not a special case any one
    // resolver has to opt into. Asserted directly, once, so a future accidental Tier 2 resolver
    // addition (e.g. someone adding `RubyCrossFileResolver`) doesn't silently pass this repo's
    // own tier-boundary check without this plan being revisited. Ruby stands in for "any shipped
    // Tier 2 language" — the same assertion would hold for java/rust/c/cpp/csharp.
    it("returns false for every shipped Tier 2 language (Tier 2 never gets a CrossFileResolver)", async () => {
      expect(resolver.supports("ruby")).toBe(false);
      expect(resolver.supports("java")).toBe(false);
      expect(resolver.supports("rust")).toBe(false);
      expect(resolver.supports("c")).toBe(false);
      expect(resolver.supports("cpp")).toBe(false);
      expect(resolver.supports("csharp")).toBe(false);
    });
  });

  describe("relative import resolution", () => {
    it("resolves a same-directory relative specifier to the right repoFiles entry", async () => {
      const repoFiles = [
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        { path: "src/helper.ts", language: "typescript", content: "export function helper(): void {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "helper",
          fromModule: "./helper",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("src/index.ts", "run"),
        toQualifiedName: qualifiedName("src/helper.ts", "helper"),
        toPath: sourceId("src/helper.ts"),
        toModule: "./helper",
      });
    });

    it("resolves a parent-directory specifier through index.ts resolution", async () => {
      const repoFiles = [
        { path: "src/features/widget.ts", language: "typescript", content: "// caller\n" },
        { path: "src/utils/index.ts", language: "typescript", content: "export function format(): void {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/features/widget.ts"),
          path: "src/features/widget.ts",
          language: "typescript",
          importedName: "format",
          fromModule: "../utils",
          usedBy: [qualifiedName("src/features/widget.ts", "render")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("src/utils/index.ts"));
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("src/utils/index.ts", "format"));
    });

    it("produces no edge for an import with no usedBy references (nothing to attribute)", async () => {
      const repoFiles = [{ path: "src/helper.ts", language: "typescript", content: "export function helper(): void {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "helper",
          fromModule: "./helper",
          usedBy: [],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("bare/external specifiers", () => {
    it("drops a bare package specifier rather than guessing, when no tsconfig is present", async () => {
      const repoFiles = [{ path: "src/index.ts", language: "typescript", content: "// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "debounce",
          fromModule: "lodash",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });

    it("drops a scoped bare package specifier the same way", async () => {
      const repoFiles = [{ path: "src/index.ts", language: "typescript", content: "// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "shared",
          fromModule: "@acme/shared",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("tsconfig.json path-alias resolution", () => {
    it("resolves a @/* alias when tsconfig.json declares one (comments/trailing commas tolerated)", async () => {
      const tsconfigContent = `{
        // path aliases for this container
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"],
          },
        },
      }`;
      const repoFiles = [
        { path: "tsconfig.json", language: "json", content: tsconfigContent },
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        { path: "src/helper.ts", language: "typescript", content: "export function helper(): void {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "helper",
          fromModule: "@/helper",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("src/helper.ts"));
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("src/helper.ts", "helper"));
    });

    it("leaves alias resolution simply unavailable (not an error) when no tsconfig.json exists", async () => {
      const repoFiles = [
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        { path: "src/helper.ts", language: "typescript", content: "export function helper(): void {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "helper",
          fromModule: "@/helper",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      // Same alias specifier as the previous test, but with no tsconfig.json in repoFiles at
      // all — must be dropped exactly like an ordinary bare specifier, not guessed at or thrown.
      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("target resolution — matched vs. unmatched/ambiguous symbol", () => {
    it("returns toQualifiedName when the imported name matches exactly one declared symbol", async () => {
      const repoFiles = [
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        { path: "src/helper.ts", language: "typescript", content: "export function helper(): void {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "helper",
          fromModule: "./helper",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("src/helper.ts", "helper"));
      expect(edges[0]!.toPath).toBe(sourceId("src/helper.ts"));
    });

    it("returns toQualifiedName: null with a real toPath for a namespace import (wildcard target)", async () => {
      const repoFiles = [
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        { path: "src/helper.ts", language: "typescript", content: "export function helper(): void {}\n" },
      ];
      // `import * as helpers from "./helper"` — the local binding name "helpers" never matches
      // any declared symbol's own bare name in the target file.
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "helpers",
          fromModule: "./helper",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("src/helper.ts"));
    });

    it("returns toQualifiedName: null with a real toPath when the bare name is genuinely ambiguous", async () => {
      const repoFiles = [
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        {
          path: "src/shapes.ts",
          language: "typescript",
          content: ["export class Circle {", "  render(): void {}", "}", "export class Square {", "  render(): void {}", "}", ""].join("\n"),
        },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "render",
          fromModule: "./shapes",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("src/shapes.ts"));
    });
  });
});
