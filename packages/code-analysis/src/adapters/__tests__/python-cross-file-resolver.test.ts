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

import { PythonCrossFileResolver, type PythonCrossContainerEvent } from "../python-cross-file-resolver.js";
import type { CrossContainerCandidate, ManifestExtractionRunner, UnresolvedImport } from "../../domain/ports.js";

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("acme/pricing.py", "calculate"));
      expect(edges[0]!.toPath).toBe(sourceId("acme/pricing.py"));
    });
  });

  describe("extractCandidateName() — pyproject.toml", () => {
    // ASYNC (docs/plans/plan-workstream-d.md Phase 3): the port's `extractCandidateName?()`
    // widened to `Promise<string | null>` — every call below is awaited to match.
    it("extracts [project].name (PEP 621)", async () => {
      const r = new PythonCrossFileResolver();
      const manifest = ['[project]', 'name = "acme-pricing"', 'version = "1.0.0"'].join("\n");
      expect(await r.extractCandidateName(manifest)).toBe("acme_pricing");
    });

    it("falls back to [tool.poetry].name when [project].name is absent", async () => {
      const r = new PythonCrossFileResolver();
      const manifest = ['[tool.poetry]', 'name = "acme-pricing"', 'version = "1.0.0"'].join("\n");
      expect(await r.extractCandidateName(manifest)).toBe("acme_pricing");
    });

    it("prefers [project].name over [tool.poetry].name when both are present", async () => {
      const r = new PythonCrossFileResolver();
      const manifest = [
        '[project]',
        'name = "modern-name"',
        '[tool.poetry]',
        'name = "legacy-name"',
      ].join("\n");
      expect(await r.extractCandidateName(manifest)).toBe("modern_name");
    });

    it("returns null for malformed TOML — never guessed", async () => {
      const r = new PythonCrossFileResolver();
      expect(await r.extractCandidateName("[project\nname = ")).toBeNull();
    });

    it("returns null when neither [project].name nor [tool.poetry].name is a non-empty string", async () => {
      const r = new PythonCrossFileResolver();
      expect(await r.extractCandidateName('[project]\nversion = "1.0.0"')).toBeNull();
      expect(await r.extractCandidateName('[project]\nname = ""')).toBeNull();
      expect(await r.extractCandidateName("build-backend = \"setuptools.build_meta\"")).toBeNull();
    });

    it("rejects an oversized manifest BEFORE parsing it, firing manifest-size-exceeded with no manifest content in the payload", async () => {
      const events: PythonCrossContainerEvent[] = [];
      const r = new PythonCrossFileResolver({ maxManifestBytes: 10, onCrossContainerEvent: (event) => events.push(event) });

      const oversizedManifest = '[project]\nname = "this-name-is-long-enough-to-exceed-the-cap"';
      expect(await r.extractCandidateName(oversizedManifest)).toBeNull();

      expect(events).toEqual([{ type: "manifest-size-exceeded", byteLength: Buffer.byteLength(oversizedManifest, "utf8") }]);
      // Structural field only — the payload must never carry the manifest's own content.
      expect(JSON.stringify(events)).not.toContain("this-name-is-long-enough-to-exceed-the-cap");
    });
  });

  describe("extractCandidateName() — setup.py fallback (docs/plans/plan-workstream-d.md Phase 3)", () => {
    // A fake ManifestExtractionRunner — the real worker-thread-backed implementation lives in
    // packages/indexing (code-analysis/'s own zero-I/O-leaf property means this package never
    // spawns a worker itself); this resolver's OWN contract is exhaustively covered by faking the
    // injected port, mirroring how `codeParser` is faked elsewhere in this same file.
    function fakeRunner(behavior: (manifestKind: "setup.py", content: string, timeoutMicros: number) => Promise<string | null>): ManifestExtractionRunner {
      return { extractManifestName: behavior };
    }

    it("dispatches non-TOML content (a real setup.py) to manifestExtractionRunner and returns its result", async () => {
      const calls: Array<{ manifestKind: string; content: string; timeoutMicros: number }> = [];
      const r = new PythonCrossFileResolver({
        timeoutMicros: 12_345,
        manifestExtractionRunner: fakeRunner(async (manifestKind, content, timeoutMicros) => {
          calls.push({ manifestKind, content, timeoutMicros });
          return "acme-pricing";
        }),
      });

      const setupPy = 'from setuptools import setup\nsetup(name="acme-pricing", version="1.0.0")\n';
      expect(await r.extractCandidateName(setupPy)).toBe("acme_pricing");
      expect(calls).toEqual([{ manifestKind: "setup.py", content: setupPy, timeoutMicros: 12_345 }]);
    });

    it("does NOT dispatch to manifestExtractionRunner when pyproject.toml already yields a name", async () => {
      const r = new PythonCrossFileResolver({
        manifestExtractionRunner: fakeRunner(async () => {
          throw new Error("must not be called — pyproject.toml already resolved a name");
        }),
      });
      const manifest = '[project]\nname = "acme-pricing"\n';
      expect(await r.extractCandidateName(manifest)).toBe("acme_pricing");
    });

    it("falls back to manifestExtractionRunner when pyproject.toml parses but declares no name", async () => {
      const r = new PythonCrossFileResolver({
        manifestExtractionRunner: fakeRunner(async () => "from-setup-py"),
      });
      // Valid TOML, but no [project].name / [tool.poetry].name — tryExtractFromPyprojectToml
      // returns null, so this still reaches the fallback (this exact manifest would never
      // realistically ALSO be a setup.py, but the resolver has no filename to know which format
      // it was handed — only content, per extractCandidateName's own port contract).
      expect(await r.extractCandidateName('build-backend = "setuptools.build_meta"')).toBe("from_setup_py");
    });

    it("returns null for setup.py-shaped content when no manifestExtractionRunner is injected — degrades, never crashes", async () => {
      const r = new PythonCrossFileResolver();
      const setupPy = 'setup(name="acme-pricing")';
      expect(await r.extractCandidateName(setupPy)).toBeNull();
    });

    it("returns whatever manifestExtractionRunner itself returns, including null (never guessed further)", async () => {
      const r = new PythonCrossFileResolver({
        manifestExtractionRunner: fakeRunner(async () => null),
      });
      expect(await r.extractCandidateName("setup(version=\"1.0.0\")")).toBeNull();
    });

    it("still applies checkManifestSizeCap BEFORE dispatching to manifestExtractionRunner", async () => {
      const events: PythonCrossContainerEvent[] = [];
      const r = new PythonCrossFileResolver({
        maxManifestBytes: 10,
        onCrossContainerEvent: (event) => events.push(event),
        manifestExtractionRunner: fakeRunner(async () => {
          throw new Error("must not be called — oversized manifest must never reach the runner");
        }),
      });
      const oversizedSetupPy = 'setup(name="this-is-definitely-over-the-tiny-cap")';
      expect(await r.extractCandidateName(oversizedSetupPy)).toBeNull();
      expect(events).toEqual([{ type: "manifest-size-exceeded", byteLength: Buffer.byteLength(oversizedSetupPy, "utf8") }]);
    });
  });

  describe("cross-container candidate matching for a locally-unresolved absolute import", () => {
    function candidate(containerId: string, packageName: string): CrossContainerCandidate {
      const [repo, branch] = containerId.split("#") as [string, string];
      return { containerId, repo, branch, packageName, manifestBasename: "pyproject.toml" };
    }

    it("matches an unresolved absolute import's top-level package segment against a tenant-wide candidate's declared pyproject name", async () => {
      const repoFiles = [{ path: "main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "Logger",
          fromModule: "acme_logging.logger",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "acme_logging")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("main.py", "run"),
        toQualifiedName: null,
        toPath: "acme/logging-repo:main:#external-package:acme_logging",
        toModule: "acme_logging.logger",
      });
    });

    it("matches a hyphenated pyproject.toml distribution name against its underscore import form (PEP 503-style normalization, code-review fix 2026-09-28)", async () => {
      const repoFiles = [{ path: "main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "Logger",
          fromModule: "acme_pricing.logger",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];
      // The candidate's packageName is exactly what extractCandidateName would return for a real
      // `pyproject.toml` declaring `name = "acme-pricing"` (normalized to "acme_pricing") — the
      // import's own top-level segment ("acme_pricing") must match it even though a real PyPA
      // distribution name conventionally uses hyphens, not underscores.
      const candidates = [candidate("acme/pricing-repo#main", "acme_pricing")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/pricing-repo:main:#external-package:acme_pricing");
    });

    it("never checks a locally-unresolved RELATIVE import against cross-container candidates — dropped, not guessed", async () => {
      const repoFiles = [{ path: "main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "missing",
          fromModule: ".missing",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];
      // A candidate that would match if the (broken) relative import's own text were treated as
      // a top-level package segment — it must never be consulted for a relative specifier.
      const candidates = [candidate("acme/other-repo#main", ".missing")];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    it("still drops an unresolved absolute import with no matching candidate — dropped, not guessed", async () => {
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
      const candidates = [candidate("acme/other-repo#main", "unrelated")];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    it("prefers a successful local absolute-import resolution over a same-name cross-container candidate", async () => {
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
      // A candidate that would ALSO match on the "acme" top-level segment, if cross-container
      // matching were consulted — it must not be, since local resolution already succeeded.
      const candidates = [candidate("acme/other-repo#main", "acme")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("acme/pricing.py"));
    });

    it("picks the lexicographically-smallest containerId and logs cross-container-name-collision when more than one candidate shares a package name", async () => {
      const events: PythonCrossContainerEvent[] = [];
      const r = new PythonCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

      const repoFiles = [{ path: "main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "Logger",
          fromModule: "acme_logging.logger",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];
      const candidates = [candidate("acme/zeta#main", "acme_logging"), candidate("acme/alpha#main", "acme_logging")];

      const edges = await r.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/alpha:main:#external-package:acme_logging");
      expect(events).toEqual([
        {
          type: "cross-container-name-collision",
          packageName: "acme_logging",
          candidateContainerIds: ["acme/alpha#main", "acme/zeta#main"],
          winningContainerId: "acme/alpha#main",
        },
      ]);
    });

    it("does not log a collision event when only one candidate matches", async () => {
      const events: PythonCrossContainerEvent[] = [];
      const r = new PythonCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

      const repoFiles = [{ path: "main.py", language: "python", content: "# caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.py"),
          path: "main.py",
          language: "python",
          importedName: "Logger",
          fromModule: "acme_logging.logger",
          usedBy: [qualifiedName("main.py", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "acme_logging")];

      const edges = await r.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(events).toEqual([]);
    });
  });
});
