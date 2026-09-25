// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for PythonCrossFileResolver
// — docs/plans/plan-code-ast-analysis.md's Phase 5. Mirrors `typescript-cross-file-resolver.test.
// ts`'s own shape exactly: a real `TreeSitterCodeParser` (real, local, offline .wasm grammar)
// against a small in-memory `repoFiles` listing, exercising ONLY this resolver's own port
// contract.
//
// The relative-import cases below construct `UnresolvedImport.fromModule` directly (a leading-
// dots-plus-optional-dotted-path string, e.g. ".pricing"/"."/"..shared") rather than deriving it
// from a real parsed `from .pricing import Calculator` statement — see `python-cross-file-
// resolver.ts`'s own header comment for why: the already-shipped `PYTHON_IMPORTS_QUERY` doesn't
// yet emit an `ImportReference` for any relative import at all (a real, confirmed gap in a prior
// phase's query, out of THIS phase's scope to fix). This still validly proves this resolver's own
// `resolve()` port contract against the exact shape a fixed query would produce.

import { beforeAll, describe, expect, it } from "vitest";

import { PythonCrossFileResolver } from "../python-cross-file-resolver.js";
import type { UnresolvedImport } from "../../domain/ports.js";

const REPO = "acme/repo";
const BRANCH = "main";

function sourceId(path: string): string {
  return `${REPO}:${BRANCH}:${path}`;
}

function qualifiedName(path: string, symbolPath: string): string {
  return `${sourceId(path)}#${symbolPath}`;
}

describe("PythonCrossFileResolver", () => {
  let resolver: PythonCrossFileResolver;

  beforeAll(async () => {
    resolver = new PythonCrossFileResolver();
    await resolver.preload();
  });

  describe("supports()", () => {
    it("returns true for python", async () => {
      expect(resolver.supports("python")).toBe(true);
    });

    it("returns false for a language this resolver doesn't handle", async () => {
      expect(resolver.supports("php")).toBe(false);
      expect(resolver.supports("go")).toBe(false);
    });
  });

  describe("absolute import resolution", () => {
    it("resolves a dotted absolute import against the container's own __init__.py-rooted package tree", async () => {
      const repoFiles = [
        { path: "acme/__init__.py", language: "python", content: "" },
        { path: "acme/pricing.py", language: "python", content: "def calculate():\n    return 42\n" },
        { path: "main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "calculate",
          fromModule: "acme.pricing",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("main.py", "run"),
        toQualifiedName: qualifiedName("acme/pricing.py", "calculate"),
        toPath: sourceId("acme/pricing.py"),
        toModule: "acme.pricing",
      });
    });

    it("resolves the same import when the package tree is nested under a src/ layout", async () => {
      const repoFiles = [
        { path: "src/acme/__init__.py", language: "python", content: "" },
        { path: "src/acme/pricing.py", language: "python", content: "def calculate():\n    return 42\n" },
        { path: "src/main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/main.py"),
          path: "src/main.py",
          language: "python",
          importedName: "calculate",
          fromModule: "acme.pricing",
          usedBy: [qualifiedName("src/main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("src/acme/pricing.py"));
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("src/acme/pricing.py", "calculate"));
    });

    it("prefers a shallower top-level package over a deeper one even when the deeper directory's own path is a SHORTER string (depth-based tie-break, not string-length)", async () => {
      const repoFiles = [
        // Shallow (depth 1) but long directory name — must still win over the deep-but-short one.
        { path: "toplevelpkgname/pricing/__init__.py", language: "python", content: "" },
        { path: "toplevelpkgname/pricing/calculator.py", language: "python", content: "def calculate():\n    return 1\n" },
        // Deep (depth 2) but short directory name — a string-length sort would try this FIRST.
        { path: "a/b/pricing/__init__.py", language: "python", content: "" },
        { path: "a/b/pricing/calculator.py", language: "python", content: "def calculate():\n    return 2\n" },
        { path: "main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "calculate",
          fromModule: "pricing.calculator",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("toplevelpkgname/pricing/calculator.py"));
    });

    it("produces no edge for an import with no usedBy references (nothing to attribute)", async () => {
      const repoFiles = [{ path: "acme/__init__.py", language: "python", content: "" }, { path: "acme/pricing.py", language: "python", content: "def calculate(): pass\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "calculate",
          fromModule: "acme.pricing",
          usedBy: [],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("relative import resolution", () => {
    it("resolves a level-1 relative import ('from .pricing import Calculate') to the caller's own directory", async () => {
      const repoFiles = [
        { path: "acme/__init__.py", language: "python", content: "" },
        { path: "acme/pricing.py", language: "python", content: "def calculate():\n    return 42\n" },
        { path: "acme/main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("acme/main.py"),
          path: "acme/main.py",
          language: "python",
          importedName: "calculate",
          fromModule: ".pricing",
          usedBy: [qualifiedName("acme/main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("acme/pricing.py"));
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("acme/pricing.py", "calculate"));
    });

    it("resolves a bare-prefix relative import ('from . import calculator') to the named submodule itself", async () => {
      const repoFiles = [
        { path: "acme/__init__.py", language: "python", content: "" },
        { path: "acme/calculator.py", language: "python", content: "def calculate():\n    return 42\n" },
        { path: "acme/main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("acme/main.py"),
          path: "acme/main.py",
          language: "python",
          importedName: "calculator",
          fromModule: ".",
          usedBy: [qualifiedName("acme/main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("acme/calculator.py"));
      // The importedName IS the module itself here — no same-named declared symbol inside it —
      // so this is correctly a whole-module import, toQualifiedName: null.
      expect(edges[0]!.toQualifiedName).toBeNull();
    });

    it("resolves a level-2 relative import ('from ..shared import util') by walking up one more parent package", async () => {
      const repoFiles = [
        { path: "acme/__init__.py", language: "python", content: "" },
        { path: "acme/shared.py", language: "python", content: "def util():\n    return 1\n" },
        { path: "acme/pkg/__init__.py", language: "python", content: "" },
        { path: "acme/pkg/main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("acme/pkg/main.py"),
          path: "acme/pkg/main.py",
          language: "python",
          importedName: "util",
          fromModule: "..shared",
          usedBy: [qualifiedName("acme/pkg/main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("acme/shared.py"));
      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("acme/shared.py", "util"));
    });
  });

  describe("dynamic/unmatchable imports — dropped, never guessed", () => {
    it("drops an absolute import that matches no real directory structure (e.g. a sys.path-manipulated import)", async () => {
      const repoFiles = [{ path: "main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "something",
          fromModule: "dynamically.injected.module",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });

    it("drops a relative import whose resolved module doesn't actually exist in repoFiles", async () => {
      const repoFiles = [{ path: "acme/__init__.py", language: "python", content: "" }, { path: "acme/main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("acme/main.py"),
          path: "acme/main.py",
          language: "python",
          importedName: "missing",
          fromModule: ".missing",
          usedBy: [qualifiedName("acme/main.py", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles)).toEqual([]);
    });
  });

  describe("target resolution — matched vs. unmatched/ambiguous symbol", () => {
    it("returns toQualifiedName: null with a real toPath when the bare name is genuinely ambiguous", async () => {
      const repoFiles = [
        { path: "acme/__init__.py", language: "python", content: "" },
        {
          path: "acme/shapes.py",
          language: "python",
          content: ["class Circle:", "    def render(self):", "        pass", "", "class Square:", "    def render(self):", "        pass", ""].join("\n"),
        },
        { path: "acme/main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("acme/main.py"),
          path: "acme/main.py",
          language: "python",
          importedName: "render",
          fromModule: "acme.shapes",
          usedBy: [qualifiedName("acme/main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("acme/shapes.py"));
    });

    it("returns toQualifiedName when the imported name matches exactly one declared symbol", async () => {
      const repoFiles = [
        { path: "acme/__init__.py", language: "python", content: "" },
        { path: "acme/pricing.py", language: "python", content: "def calculate():\n    return 42\n" },
        { path: "acme/main.py", language: "python", content: "# caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("acme/main.py"),
          path: "acme/main.py",
          language: "python",
          importedName: "calculate",
          fromModule: "acme.pricing",
          usedBy: [qualifiedName("acme/main.py", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles);

      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("acme/pricing.py", "calculate"));
      expect(edges[0]!.toPath).toBe(sourceId("acme/pricing.py"));
    });
  });
});
