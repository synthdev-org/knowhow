// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for PhpCrossFileResolver —
// docs/plans/plan-code-ast-analysis.md's Phase 5. Mirrors `typescript-cross-file-resolver.test.
// ts`'s own shape exactly: a real `TreeSitterCodeParser` (real, local, offline .wasm grammar)
// against a small in-memory `repoFiles` listing, exercising ONLY this resolver's own port
// contract — `resolve-cross-file-edges.ts`'s orchestration is out of scope here (covered by its
// own integration suite).

import { beforeAll, describe, expect, it } from "vitest";

import { PhpCrossFileResolver, type PhpCrossContainerEvent } from "../php-cross-file-resolver.js";
import type { CrossContainerCandidate, UnresolvedImport } from "../../domain/ports.js";

const REPO = "acme/repo";
const BRANCH = "main";

function sourceId(path: string): string {
  return `${REPO}:${BRANCH}:${path}`;
}

function qualifiedName(path: string, symbolPath: string): string {
  return `${sourceId(path)}#${symbolPath}`;
}

const COMPOSER_JSON = JSON.stringify({
  autoload: { "psr-4": { "Acme\\Pricing\\": "src/Pricing/", "Acme\\": "src/" } },
});

describe("PhpCrossFileResolver", () => {
  let resolver: PhpCrossFileResolver;

  beforeAll(async () => {
    resolver = new PhpCrossFileResolver();
    await resolver.preload();
  });

  describe("supports()", () => {
    it("returns true for php", async () => {
      expect(resolver.supports("php")).toBe(true);
    });

    it("returns false for a language this resolver doesn't handle", async () => {
      expect(resolver.supports("go")).toBe(false);
      expect(resolver.supports("python")).toBe(false);
      expect(resolver.supports("typescript")).toBe(false);
    });
  });

  describe("PSR-4 resolution", () => {
    it("resolves a use statement to the right repoFiles entry via the composer.json psr-4 map", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" },
        {
          path: "src/Pricing/Calculator.php",
          language: "php",
          content: "<?php\n\nclass Calculator\n{\n    public function total(): int\n    {\n        return 0;\n    }\n}\n",
        },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "InvoiceService.charge")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("src/Billing/Invoice.php", "InvoiceService.charge"),
        toQualifiedName: qualifiedName("src/Pricing/Calculator.php", "Calculator"),
        toPath: sourceId("src/Pricing/Calculator.php"),
        toModule: "Acme\\Pricing\\Calculator",
      });
    });

    it("prefers the longest matching PSR-4 prefix", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Caller.php", language: "php", content: "<?php\n// caller\n" },
        // "Acme\" -> "src/" would give "src/Other.php"; "Acme\Pricing\" is more specific and
        // should win, giving "src/Pricing/Other.php" instead.
        { path: "src/Other.php", language: "php", content: "<?php\nclass Other {}\n" },
        { path: "src/Pricing/Other.php", language: "php", content: "<?php\nclass Other {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Caller.php"),
          path: "src/Caller.php",
          language: "php",
          importedName: "Other",
          fromModule: "Acme\\Pricing\\Other",
          usedBy: [qualifiedName("src/Caller.php", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("src/Pricing/Other.php"));
    });

    it("resolves via the PSR-4 empty-string flat-namespace catch-all ({\"\": \"src/\"})", async () => {
      const composerJson = JSON.stringify({ autoload: { "psr-4": { "": "src/" } } });
      const repoFiles = [
        { path: "composer.json", language: "json", content: composerJson },
        { path: "src/Caller.php", language: "php", content: "<?php\n// caller\n" },
        { path: "src/Calculator.php", language: "php", content: "<?php\nclass Calculator {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Caller.php"),
          path: "src/Caller.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Calculator",
          usedBy: [qualifiedName("src/Caller.php", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("src/Calculator.php"));
    });

    it("produces no edge for an import with no usedBy references (nothing to attribute)", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Pricing/Calculator.php", language: "php", content: "<?php\nclass Calculator {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });
  });

  describe("unresolved imports — dropped, never guessed", () => {
    it("drops every import when no composer.json is present", async () => {
      const repoFiles = [{ path: "src/Pricing/Calculator.php", language: "php", content: "<?php\nclass Calculator {}\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });

    it("drops a use statement whose namespace matches no configured PSR-4 prefix", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Logger",
          fromModule: "Vendor\\Logging\\Logger", // no configured prefix covers "Vendor\"
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });

    it("drops a use statement whose resolved file doesn't actually exist in repoFiles", async () => {
      const repoFiles = [{ path: "composer.json", language: "json", content: COMPOSER_JSON }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];

      expect(await resolver.resolve(imports, repoFiles, [])).toEqual([]);
    });
  });

  describe("target resolution — matched vs. unmatched/ambiguous symbol", () => {
    it("returns toQualifiedName: null with a real toPath when the imported name matches zero declared symbols", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Pricing/Calculator.php", language: "php", content: "<?php\nclass Calculator {}\n" },
      ];
      // Aliased to a name that doesn't correspond to any declared symbol in the target file.
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "PricingCalculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("src/Pricing/Calculator.php"));
    });

    it("returns toQualifiedName: null with a real toPath when the bare name is genuinely ambiguous", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        {
          path: "src/Pricing/Shapes.php",
          language: "php",
          content: ["<?php", "class Circle { public function render(): void {} }", "class Square { public function render(): void {} }", ""].join("\n"),
        },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "render",
          fromModule: "Acme\\Pricing\\Shapes",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toQualifiedName).toBeNull();
      expect(edges[0]!.toPath).toBe(sourceId("src/Pricing/Shapes.php"));
    });

    it("returns toQualifiedName when the imported name matches exactly one declared symbol", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Pricing/Calculator.php", language: "php", content: "<?php\nclass Calculator {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];

      const edges = await resolver.resolve(imports, repoFiles, []);

      expect(edges[0]!.toQualifiedName).toBe(qualifiedName("src/Pricing/Calculator.php", "Calculator"));
      expect(edges[0]!.toPath).toBe(sourceId("src/Pricing/Calculator.php"));
    });
  });

  describe("extractCandidateName()", () => {
    // ASYNC (docs/plans/plan-workstream-d.md Phase 3): the port's `extractCandidateName?()`
    // widened to `Promise<string | null>` — every call below is awaited to match.
    //
    // CORRECTED (code-review, 2026-09-28): this now extracts the top-level (vendor) namespace
    // segment of composer.json's own `autoload.psr-4` map, NOT the `"name"` field — the `"name"`
    // field (e.g. "acme/pricing") has no required relationship to the actual PSR-4 namespace a
    // package autoloads under (e.g. "Acme\Pricing\"), so comparing it against a locally-unresolved
    // `use` statement's namespace segment almost never matched in real Composer packages.
    it("extracts the top-level segment of composer.json's first autoload.psr-4 prefix", async () => {
      const r = new PhpCrossFileResolver();
      const manifest = JSON.stringify({ name: "acme/pricing", autoload: { "psr-4": { "Acme\\Pricing\\": "src/" } } });
      expect(await r.extractCandidateName(manifest)).toBe("Acme");
    });

    it("returns null for malformed JSON — never guessed", async () => {
      const r = new PhpCrossFileResolver();
      expect(await r.extractCandidateName("{not valid json")).toBeNull();
    });

    it("returns null when autoload.psr-4 is missing, empty, or only has the flat/empty-string catch-all prefix — never falls back to the name field", async () => {
      const r = new PhpCrossFileResolver();
      expect(await r.extractCandidateName(JSON.stringify({ name: "acme/pricing" }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify({ name: "acme/pricing", autoload: {} }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify({ name: "acme/pricing", autoload: { "psr-4": {} } }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify({ name: "acme/pricing", autoload: { "psr-4": { "": "src/" } } }))).toBeNull();
      expect(await r.extractCandidateName(JSON.stringify(["not", "an", "object"]))).toBeNull();
    });

    it("rejects an oversized manifest BEFORE parsing it, firing manifest-size-exceeded with no manifest content in the payload", async () => {
      const events: PhpCrossContainerEvent[] = [];
      const r = new PhpCrossFileResolver({ maxManifestBytes: 10, onCrossContainerEvent: (event) => events.push(event) });

      const oversizedManifest = JSON.stringify({ autoload: { "psr-4": { "ThisNamespaceIsLongEnoughToExceedTheCap\\": "src/" } } });
      expect(await r.extractCandidateName(oversizedManifest)).toBeNull();

      expect(events).toEqual([{ type: "manifest-size-exceeded", byteLength: Buffer.byteLength(oversizedManifest, "utf8") }]);
      // Structural field only — the payload must never carry the manifest's own content.
      expect(JSON.stringify(events)).not.toContain("ThisNamespaceIsLongEnoughToExceedTheCap");
    });
  });

  describe("cross-container candidate matching for a locally-unresolved use statement", () => {
    function candidate(containerId: string, packageName: string): CrossContainerCandidate {
      const [repo, branch] = containerId.split("#") as [string, string];
      return { containerId, repo, branch, packageName, manifestBasename: "composer.json" };
    }

    it("matches an unresolved FQN's top-level namespace segment against a tenant-wide candidate's declared composer name", async () => {
      const repoFiles = [{ path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Logger",
          fromModule: "Acme\\Logging\\Logger",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "Acme")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]).toEqual({
        fromQualifiedName: qualifiedName("src/Billing/Invoice.php", "run"),
        toQualifiedName: null,
        toPath: "acme/logging-repo:main:#external-package:Acme",
        toModule: "Acme\\Logging\\Logger",
      });
    });

    it("still drops an unresolved use statement with no matching candidate — dropped, not guessed", async () => {
      const repoFiles = [{ path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Logger",
          fromModule: "Vendor\\Logging\\Logger",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "Acme")];

      expect(await resolver.resolve(imports, repoFiles, candidates)).toEqual([]);
    });

    it("prefers a successful local PSR-4 resolution over a same-name cross-container candidate", async () => {
      const repoFiles = [
        { path: "composer.json", language: "json", content: COMPOSER_JSON },
        { path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" },
        { path: "src/Pricing/Calculator.php", language: "php", content: "<?php\nclass Calculator {}\n" },
      ];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Calculator",
          fromModule: "Acme\\Pricing\\Calculator",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];
      // A candidate that would ALSO match on the "Acme" top-level segment, if cross-container
      // matching were consulted — it must not be, since local PSR-4 resolution already succeeded.
      const candidates = [candidate("acme/other-repo#main", "Acme")];

      const edges = await resolver.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe(sourceId("src/Pricing/Calculator.php"));
    });

    it("picks the lexicographically-smallest containerId and logs cross-container-name-collision when more than one candidate shares a package name", async () => {
      const events: PhpCrossContainerEvent[] = [];
      const r = new PhpCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

      const repoFiles = [{ path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Logger",
          fromModule: "Acme\\Logging\\Logger",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];
      const candidates = [candidate("acme/zeta#main", "Acme"), candidate("acme/alpha#main", "Acme")];

      const edges = await r.resolve(imports, repoFiles, candidates);

      expect(edges).toHaveLength(1);
      expect(edges[0]!.toPath).toBe("acme/alpha:main:#external-package:Acme");
      expect(events).toEqual([
        {
          type: "cross-container-name-collision",
          packageName: "Acme",
          candidateContainerIds: ["acme/alpha#main", "acme/zeta#main"],
          winningContainerId: "acme/alpha#main",
        },
      ]);
    });

    it("does not log a collision event when only one candidate matches", async () => {
      const events: PhpCrossContainerEvent[] = [];
      const r = new PhpCrossFileResolver({ onCrossContainerEvent: (event) => events.push(event) });
      await r.preload();

      const repoFiles = [{ path: "src/Billing/Invoice.php", language: "php", content: "<?php\n// caller\n" }];
      const imports: UnresolvedImport[] = [
        {
          documentSourceID: sourceId("src/Billing/Invoice.php"),
          path: "src/Billing/Invoice.php",
          language: "php",
          importedName: "Logger",
          fromModule: "Acme\\Logging\\Logger",
          usedBy: [qualifiedName("src/Billing/Invoice.php", "run")],
        },
      ];
      const candidates = [candidate("acme/logging-repo#main", "Acme")];

      await r.resolve(imports, repoFiles, candidates);

      expect(events).toEqual([]);
    });
  });
});
