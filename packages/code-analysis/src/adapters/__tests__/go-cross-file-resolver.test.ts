// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for GoCrossFileResolver —
// docs/plans/plan-code-ast-analysis.md's Phase 5. Mirrors `typescript-cross-file-resolver.test.
// ts`'s own shape exactly: a real `TreeSitterCodeParser` (real, local, offline .wasm grammar)
// against a small in-memory `repoFiles` listing, exercising ONLY this resolver's own port
// contract.

import { beforeAll, describe, expect, it } from "vitest";

import { GoCrossFileResolver } from "../go-cross-file-resolver.js";
import type { UnresolvedImport } from "../../domain/ports.js";

const REPO = "acme/repo";
const BRANCH = "main";
const GO_MOD = "module github.com/acme/repo\n\ngo 1.21\n";

function sourceId(path: string): string {
  return `${REPO}:${BRANCH}:${path}`;
}

function qualifiedName(path: string, symbolPath: string): string {
  return `${sourceId(path)}#${symbolPath}`;
}

describe("GoCrossFileResolver", () => {
  let resolver: GoCrossFileResolver;

  beforeAll(async () => {
    resolver = new GoCrossFileResolver();
    await resolver.preload();
  });

  describe("supports()", () => {
    it("returns true for go", async () => {
      expect(resolver.supports("go")).toBe(true);
    });

    it("returns false for a language this resolver doesn't handle", async () => {
      expect(resolver.supports("php")).toBe(false);
      expect(resolver.supports("python")).toBe(false);
    });
  });

  describe("module-path resolution", () => {
    it("resolves an internal import path to the right package directory's declared symbol", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        {
          path: "pkg/pricing/calc.go",
          language: "go",
          content: "package pricing\n\nfunc Calculate() int {\n\treturn 42\n}\n",
        },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "pricing",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      // `importedName` here is "pricing" — the package's own bound name (per Go semantics), which
      // never matches a declared symbol by name (fixed gap: this used to always fall through to
      // the file-level fallback for this exact reason). "pkg/pricing" declares exactly ONE symbol
      // total ("Calculate"), which is unambiguous regardless of the bare name a caller actually
      // used to reach it — see `resolveTargetSymbol`'s own doc comment for why a package's total
      // declared-symbol count, not a name match against `importedName`, is this resolver's real
      // "uniquely determinable" test.
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("pkg/pricing/calc.go", "Calculate"));
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/calc.go"));
      expect(edges[0]!.toModule).toBe("github.com/acme/repo/pkg/pricing");
    });

    it("does NOT guess a symbol when the target package declares two DIFFERENT symbols via an ordinary package-qualified call (falls back to the directory-representative file, per this resolver's own 'uniquely determinable' contract)", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        { path: "pkg/pricing/calc.go", language: "go", content: "package pricing\n\nfunc Calculate() int {\n\treturn 42\n}\n" },
        { path: "pkg/pricing/validate.go", language: "go", content: "package pricing\n\nfunc Validate() bool {\n\treturn true\n}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "pricing",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      // Two DIFFERENT declared symbols exist in the package ("Calculate" and "Validate") — which
      // one the call site actually referenced isn't carried by `UnresolvedImport` (see this
      // resolver's own header comment), so this must NOT confidently guess either one; it falls
      // back to the directory-representative file, same shape as the same-name-collision case.
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/calc.go")); // sorts first
    });

    it("does NOT guess the lone successfully-parsed symbol when a SIBLING file in the same package fails to parse (a package that actually has 2+ symbols must not look like it has exactly one)", async () => {
      const malformedGoSource = "package pricing\n\nfunc Validate( {{{ this is not valid Go\n";
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        { path: "pkg/pricing/calc.go", language: "go", content: "package pricing\n\nfunc Calculate() int {\n\treturn 42\n}\n" },
        { path: "pkg/pricing/validate.go", language: "go", content: malformedGoSource },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "pricing",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      // `validate.go` fails to parse (real syntax error, real grammar), so `allSymbols` only sees
      // "Calculate" — without the `everyFileParsed` gate this would look "uniquely determinable"
      // and confidently (and possibly wrongly) resolve to it. It must instead fall back to the
      // honest, documented "ambiguous" shape, exactly as if the package's true symbol count were
      // known to be 2+.
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/calc.go")); // sorts first
    });

    it("does NOT take the by-name coincidental-match shortcut when a SIBLING file in the same package fails to parse (the by-name fast path must be gated on everyFileParsed exactly like the count-based fallback)", async () => {
      const malformedGoSource = "package pricing\n\nfunc Broken( {{{ this is not valid Go\n";
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        // A declared symbol whose bare name coincidentally matches the package's own bound
        // import identifier ("pricing") — the only case the by-name shortcut is meant to fire for.
        { path: "pkg/pricing/thing.go", language: "go", content: "package pricing\n\nfunc pricing() {}\n" },
        { path: "pkg/pricing/broken.go", language: "go", content: malformedGoSource },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "pricing",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      // `broken.go` fails to parse, so `allSymbols` only reflects `thing.go`'s own "pricing" —
      // without gating the by-name shortcut on `everyFileParsed` this would confidently (and
      // possibly wrongly) resolve to it, since the unparsed sibling could itself have declared a
      // second same-named symbol. Must fall back to the honest "ambiguous" shape instead.
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/broken.go")); // sorts first
    });

    it("resolves the module's own root package when the import path equals the module path exactly", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "cmd/main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        { path: "root.go", language: "go", content: "package repo\n\nfunc Init() {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("cmd/main.go"),
          path: "cmd/main.go",
          language: "go",
          importedName: "repo",
          fromModule: "github.com/acme/repo",
          usedBy: [qualifiedName("cmd/main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("root.go"));
    });

    it("produces no edge for an import with no usedBy references (nothing to attribute)", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "pkg/pricing/calc.go", language: "go", content: "package pricing\n\nfunc Calculate() int { return 42 }\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "pricing",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("external imports — dropped, never guessed", () => {
    it("drops every import when no go.mod is present", async () => {
      const repoFiles = [{ path: "pkg/pricing/calc.go", language: "go", content: "package pricing\n\nfunc Calculate() int { return 42 }\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "pricing",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });

    it("drops a stdlib/third-party import path outside the module's own prefix", async () => {
      const repoFiles = [{ path: "go.mod", language: "text", content: GO_MOD }, { path: "main.go", language: "go", content: "package main\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "fmt",
          fromModule: "fmt",
          usedBy: [qualifiedName("main.go", "run")],
        },
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "other",
          fromModule: "github.com/other/module/pkg",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });

    it("drops an import whose resolved package directory has no files", async () => {
      const repoFiles = [{ path: "go.mod", language: "text", content: GO_MOD }, { path: "main.go", language: "go", content: "package main\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "missing",
          fromModule: "github.com/acme/repo/pkg/missing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("target resolution — matched vs. ambiguous symbol (package-level visibility)", () => {
    it("returns toQualifiedName and the DECLARING file's toPath when exactly one file in the package declares the symbol", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        { path: "pkg/pricing/calc.go", language: "go", content: "package pricing\n\nfunc Calculate() int {\n\treturn 42\n}\n" },
        { path: "pkg/pricing/helpers.go", language: "go", content: "package pricing\n\nfunc Round(f float64) float64 {\n\treturn f\n}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "Calculate",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("pkg/pricing/calc.go", "Calculate"));
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/calc.go"));
    });

    it("returns toQualifiedName: null with the package's directory-representative file when the bare name is ambiguous across package files", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        { path: "pkg/pricing/a.go", language: "go", content: "package pricing\n\nfunc Process() {}\n" },
        { path: "pkg/pricing/b.go", language: "go", content: "package pricing\n\nfunc Process() {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "Process",
          fromModule: "github.com/acme/repo/pkg/pricing",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      // "a.go" sorts first among the package's own files — the documented directory-
      // representative fallback (this resolver's own header comment).
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/a.go"));
    });
  });
});
