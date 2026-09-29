// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for
// TypeScriptCrossFileResolver — per docs/plans/plan-code-ast-analysis.md's Phase 4 "Tests"
// subsection. Uses the REAL `TreeSitterCodeParser` (same real-WASM-grammar judgment call
// tree-sitter-code-parser.test.ts already makes — every .wasm file ships inside its npm
// package, so this stays fast/deterministic/offline) against a small in-memory `repoFiles`
// listing, exercising ONLY this resolver's own port contract — `resolve-cross-file-edges.ts`'s
// orchestration (cursor filtering, per-language/per-file isolation, worker dispatch) is a later
// phase's job and out of scope here.

import { beforeAll, describe, expect, it } from "vitest";

import { TypeScriptCrossFileResolver, type TypeScriptCrossContainerEvent } from "../typescript-cross-file-resolver.js";
import type { CrossContainerCandidate, UnresolvedImport } from "../../domain/ports.js";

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      const edges = await resolver.resolve(imports, repoFiles, []);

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
      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });

    it("never cross-container-matches a bare specifier whose configured alias target is missing, even if its literal text happens to match a candidate's package name (code-review fix)", async () => {
      const tsconfigContent = `{
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@app/*": ["src/*"]
          }
        }
      }`;
      const repoFiles = [
        { path: "tsconfig.json", language: "json", content: tsconfigContent },
        { path: "src/index.ts", language: "typescript", content: "// caller\n" },
        // Note: no src/deleted-module.ts — the @app/* alias pattern matches this specifier, but
        // its target file was renamed/deleted, so it's a broken LOCAL reference.
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "gone",
          fromModule: "@app/deleted-module",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];
      // A sibling container's manifest happens to declare a package literally named
      // "@app/deleted-module" — without the fix, this would silently resolve to a synthetic
      // cross-container edge instead of staying dropped.
      const candidates = [
        {
          containerId: "acme/other#main",
          repo: "acme/other",
          branch: "main",
          packageName: "@app/deleted-module",
          manifestBasename: "package.json",
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("src/shapes.ts"));
    });
  });

  describe("extractCandidateName()", () => {
    // ASYNC (docs/plans/plan-workstream-d.md Phase 3): the port's `extractCandidateName?()`
    // widened to `Promise<string | null>` — every call below is awaited to match.
    it("extracts package.json's own name field", async () => {
      const r = new TypeScriptCrossFileResolver();
      expect(await r.extractCandidateName(JSON.stringify({ name: "@acme/shared", version: "1.0.0" }))).toBe("@acme/shared");
    });

    it("returns null for malformed JSON — never guessed", async () => {
      const r = new TypeScriptCrossFileResolver();
      expect(await r.extractCandidateName("{not valid json")).toBeNull();
    });

    it("returns null when the name field is missing or not a non-empty string", async () => {
      const r = new TypeScriptCrossFileResolver();
      expect(await r.extractCandidateName(JSON.stringify({ version: "1.0.0" }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify({ name: "" }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify({ name: 123 }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify(["not", "an", "object"]))).toBeNull();
    });

    // code-review fix, 2026-09-28: composer.json is also plain JSON with a top-level "name"
    // string, structurally indistinguishable from package.json by content alone — this resolver
    // must not claim it once the caller identifies the manifest's real basename, or it silently
    // steals PhpCrossFileResolver's dispatch in tenant-candidate-index-builder.ts's "first
    // non-null wins" loop (TypeScript is registered before PHP in apps/server/src/main.ts's
    // crossFileResolvers array).
    it("returns null for composer.json content even though it parses as valid JSON with a name field, when told the real basename", async () => {
      const r = new TypeScriptCrossFileResolver();
      const composerJson = JSON.stringify({ name: "acme/pricing", autoload: { "psr-4": { "Acme\\": "src/" } } });
      expect(await r.extractCandidateName(composerJson, "composer.json")).toBeNull();
    });

    it("still extracts package.json's name field when the basename is explicitly passed", async () => {
      const r = new TypeScriptCrossFileResolver();
      expect(await r.extractCandidateName(JSON.stringify({ name: "@acme/shared" }), "package.json")).toBe("@acme/shared");
    });

    it("rejects an oversized manifest BEFORE parsing it, firing manifest-size-exceeded with no manifest content in the payload", async () => {
      const events: TypeScriptCrossContainerEvent[] = [];
      const r = new TypeScriptCrossFileResolver({ maxManifestBytes: 10, onCrossContainerEvent: (event) => events.push(event) });

      const oversizedManifest = JSON.stringify({ name: "this-name-is-long-enough-to-exceed-the-cap" });
      expect(await r.extractCandidateName(oversizedManifest)).toBeNull();

      expect(events).toEqual([{ type: "manifest-size-exceeded", byteLength: Buffer.byteLength(oversizedManifest, "utf8") }]);
      // Structural field only — the payload must never carry the manifest's own content.
      expect(JSON.stringify(events)).not.toContain("this-name-is-long-enough-to-exceed-the-cap");
    });
  });

  describe("cross-container candidate matching for bare specifiers", () => {
    function candidate(containerId: string, packageName: string): CrossContainerCandidate {
      const [repo, branch] = containerId.split("#") as [string, string];
      return { containerId, repo, branch, packageName, manifestBasename: "package.json" };
    }

    it("matches a bare specifier against a tenant-wide candidate's declared package name", async () => {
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
      const candidates = [candidate("acme/shared-repo#main", "@acme/shared")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("src/index.ts", "run"),
        toQualifiedName: null,
        toPath: "acme/shared-repo:main:#external-package:@acme/shared",
        toModule: "@acme/shared",
      });
    });

    it("matches a subpath import against the package's own name, not the full specifier", async () => {
      const repoFiles = [{ path: "src/index.ts", language: "typescript", content: "// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "fp",
          fromModule: "@acme/shared/utils/fp",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];
      const candidates = [candidate("acme/shared-repo#main", "@acme/shared")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/shared-repo:main:#external-package:@acme/shared");
      expect(edges[0]!.toModule).toBe("@acme/shared/utils/fp");
    });

    it("still drops a bare specifier with no matching candidate — dropped, not guessed", async () => {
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
      const candidates = [candidate("acme/shared-repo#main", "@acme/shared")];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    // REGRESSION (code-review, 2026-09-28): CrossContainerCandidate carries no language of its
    // own — TenantCandidateIndexBuilder pools every registered resolver's candidates into ONE
    // tenant-wide array. Before `manifestBasename` was added and filtered on, a Python container's
    // pyproject.toml declaring `name = "shared-pkg"` (normalized) or a Go container's `go.mod`
    // `module shared-pkg` directive would collide with a TypeScript bare specifier of the same
    // literal text, spuriously resolving a TS import into a container written in a completely
    // different, incompatible language.
    it("never matches a candidate whose manifestBasename isn't package.json, even when its packageName is identical", async () => {
      const repoFiles = [{ path: "src/index.ts", language: "typescript", content: "// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "shared",
          fromModule: "shared-pkg",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];
      const candidates: CrossContainerCandidate[] = [
        { containerId: "acme/python-repo#main", repo: "acme/python-repo", branch: "main", packageName: "shared-pkg", manifestBasename: "pyproject.toml" },
        { containerId: "acme/go-repo#main", repo: "acme/go-repo", branch: "main", packageName: "shared-pkg", manifestBasename: "go.mod" },
      ];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    it("never cross-container-matches a broken relative specifier, even if its literal text happens to match a candidate name", async () => {
      const repoFiles = [{ path: "src/index.ts", language: "typescript", content: "// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/index.ts"),
          path: "src/index.ts",
          language: "typescript",
          importedName: "missing",
          fromModule: "./missing-file",
          usedBy: [qualifiedName("src/index.ts", "run")],
        },
      ];
      // No candidate could ever match this (relative specifiers are excluded from cross-container
      // matching entirely — this asserts the broken relative import stays dropped either way).
      const candidates = [candidate("acme/other#main", "./missing-file")];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    it("picks the lexicographically-smallest containerId and logs cross-container-name-collision when more than one candidate shares a package name", async () => {
      const events: TypeScriptCrossContainerEvent[] = [];
      const r = new TypeScriptCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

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
      const candidates = [candidate("acme/zeta#main", "@acme/shared"), candidate("acme/alpha#main", "@acme/shared")];

      const edges = await r.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/alpha:main:#external-package:@acme/shared");
      expect(events).toEqual([
        {
          type: "cross-container-name-collision",
          packageName: "@acme/shared",
          candidateContainerIds: ["acme/alpha#main", "acme/zeta#main"],
          winningContainerId: "acme/alpha#main",
        },
      ]);
    });

    it("does not log a collision event when only one candidate matches", async () => {
      const events: TypeScriptCrossContainerEvent[] = [];
      const r = new TypeScriptCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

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
      const candidates = [candidate("acme/shared-repo#main", "@acme/shared")];

      await r.resolve(imports, repoFiles, candidates);

      expect(events).toEqual([]);
    });
  });
});
