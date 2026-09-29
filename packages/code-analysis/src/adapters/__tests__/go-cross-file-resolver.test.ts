// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for GoCrossFileResolver —
// docs/plans/plan-code-ast-analysis.md's Phase 5. Mirrors `typescript-cross-file-resolver.test.
// ts`'s own shape exactly: a real `TreeSitterCodeParser` (real, local, offline .wasm grammar)
// against a small in-memory `repoFiles` listing, exercising ONLY this resolver's own port
// contract.

import { beforeAll, describe, expect, it } from "vitest";

import { GoCrossFileResolver, type GoCrossContainerEvent } from "../go-cross-file-resolver.js";
import type { CrossContainerCandidate, UnresolvedImport } from "../../domain/ports.js";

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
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

      const edges = await resolver.resolve(imports, repoFiles, []);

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

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      // "a.go" sorts first among the package's own files — the documented directory-
      // representative fallback (this resolver's own header comment).
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/a.go"));
    });
  });

  describe("extractCandidateName()", () => {
    // ASYNC (docs/plans/plan-workstream-d.md Phase 3): the port's `extractCandidateName?()`
    // widened to `Promise<string | null>` — every call below is awaited to match.
    it("extracts go.mod's own module directive", async () => {
      const r = new GoCrossFileResolver();
      expect(await r.extractCandidateName("module github.com/acme/pricing\n\ngo 1.21\n")).toBe("github.com/acme/pricing");
    });

    it("returns null when go.mod has no parseable module directive — never guessed", async () => {
      const r = new GoCrossFileResolver();
      expect(await r.extractCandidateName("go 1.21\n")).toBeNull();
    });

    it("rejects an oversized manifest BEFORE extraction, firing manifest-size-exceeded with no manifest content in the payload", async () => {
      const events: GoCrossContainerEvent[] = [];
      const r = new GoCrossFileResolver({ maxManifestBytes: 10, onCrossContainerEvent: (event) => events.push(event) });

      const oversizedManifest = "module github.com/acme/this-module-path-is-long-enough-to-exceed-the-cap\n";
      expect(await r.extractCandidateName(oversizedManifest)).toBeNull();

      expect(events).toEqual([{ type: "manifest-size-exceeded", byteLength: Buffer.byteLength(oversizedManifest, "utf8") }]);
      // Structural field only — the payload must never carry the manifest's own content.
      expect(JSON.stringify(events)).not.toContain("this-module-path-is-long-enough-to-exceed-the-cap");
    });
  });

  describe("cross-container candidate matching for a locally-unresolved import path", () => {
    function candidate(containerId: string, packageName: string): CrossContainerCandidate {
      const [repo, branch] = containerId.split("#") as [string, string];
      return { containerId, repo, branch, packageName, manifestBasename: "go.mod" };
    }

    it("matches an external import path against a tenant-wide candidate's declared go.mod module path (exact match)", async () => {
      const repoFiles = [{ path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "logging",
          fromModule: "github.com/acme/logging",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "github.com/acme/logging")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("main.go", "run"),
        toQualifiedName: null,
        toPath: "acme/logging-repo:main:#external-package:github.com/acme/logging",
        toModule: "github.com/acme/logging",
      });
    });

    it("matches an external import path against a candidate's module path as a /-bounded prefix (subpackage)", async () => {
      const repoFiles = [{ path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "logging",
          fromModule: "github.com/acme/logging/pkg/logging",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "github.com/acme/logging")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/logging-repo:main:#external-package:github.com/acme/logging");
    });

    it("still drops an unresolved import with no matching candidate — dropped, not guessed", async () => {
      const repoFiles = [{ path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "fmt",
          fromModule: "fmt",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "github.com/acme/logging")];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    it("prefers a successful local module resolution over a same-path cross-container candidate", async () => {
      const repoFiles = [
        { path: "go.mod", language: "text", content: GO_MOD },
        { path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" },
        { path: "pkg/pricing/calc.go", language: "go", content: "package pricing\n\nfunc Calculate() int { return 42 }\n" },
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
      // A candidate that would ALSO match, if cross-container matching were consulted — it must
      // not be, since local module resolution already succeeded.
      const candidates = [candidate("acme/other-repo#main", "github.com/acme/repo/pkg/pricing")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("pkg/pricing/calc.go"));
    });

    it("picks the lexicographically-smallest containerId and logs cross-container-name-collision when more than one candidate shares the same module path", async () => {
      const events: GoCrossContainerEvent[] = [];
      const r = new GoCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

      const repoFiles = [{ path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "logging",
          fromModule: "github.com/acme/logging",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];
      const candidates = [candidate("acme/zeta#main", "github.com/acme/logging"), candidate("acme/alpha#main", "github.com/acme/logging")];

      const edges = await r.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/alpha:main:#external-package:github.com/acme/logging");
      expect(events).toEqual([
        {
          type: "cross-container-name-collision",
          packageName: "github.com/acme/logging",
          candidateContainerIds: ["acme/alpha#main", "acme/zeta#main"],
          winningContainerId: "acme/alpha#main",
        },
      ]);
    });

    it("does not log a collision event when only one candidate matches", async () => {
      const events: GoCrossContainerEvent[] = [];
      const r = new GoCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

      const repoFiles = [{ path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "logging",
          fromModule: "github.com/acme/logging",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "github.com/acme/logging")];

      await r.resolve(imports, repoFiles, candidates);

      expect(events).toEqual([]);
    });

    it("prefers the most specific (longest) matching module path when candidates match at different specificities", async () => {
      const repoFiles = [{ path: "main.go", language: "go", content: "package main\n\nfunc run() {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("main.go"),
          path: "main.go",
          language: "go",
          importedName: "sub",
          fromModule: "github.com/acme/logging/sub",
          usedBy: [qualifiedName("main.go", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "github.com/acme/logging"), candidate("acme/sub-repo#main", "github.com/acme/logging/sub")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      // The MORE SPECIFIC candidate (the exact-match module path) wins over the broader prefix
      // match — no collision logged since they're not the same declared module path.
      expect(edges[0]!.toPath).toBe("acme/sub-repo:main:#external-package:github.com/acme/logging/sub");
    });
  });
});
