// Integration test — the REAL web-tree-sitter WASM runtime plus the four real Tier 1 grammar
// packages, per docs/rules/rule-testing.md rule 7 ("integration tests must use real
// dependencies"), mirroring `reranking/`'s `xenova-reranker.integration.test.ts`. This exists
// purely to prove the four grammar packages installed for
// docs/plans/plan-code-ast-analysis.md's Phase 2 are real, resolvable, and loadable by
// web-tree-sitter BEFORE the tree-sitter-code-parser.ts adapter (a later phase/agent) is built
// on top of them — every fixture below is a trivial one-line snippet, not a realistic file; a
// non-trivial per-language fixture belongs to that later adapter's own test suite.
//
// No network egress needed: unlike the ONNX reranker/embedder integration tests, every .wasm
// file here ships inside its npm package (verified at install time), so this test only touches
// the local filesystem.

import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";
import { Language, Parser } from "web-tree-sitter";

const require = createRequire(import.meta.url);

interface GrammarFixture {
  language: string;
  wasmPath: string;
  snippet: string;
}

const FIXTURES: GrammarFixture[] = [
  {
    language: "typescript",
    wasmPath: require.resolve("tree-sitter-typescript/tree-sitter-typescript.wasm"),
    snippet: "export function greet(name: string): string { return name; }\n",
  },
  {
    language: "php",
    wasmPath: require.resolve("tree-sitter-php/tree-sitter-php.wasm"),
    snippet: "<?php function greet($name) { return $name; }\n",
  },
  {
    language: "go",
    wasmPath: require.resolve("tree-sitter-go/tree-sitter-go.wasm"),
    snippet: "package main\nfunc greet(name string) string { return name }\n",
  },
  {
    language: "python",
    wasmPath: require.resolve("tree-sitter-python/tree-sitter-python.wasm"),
    snippet: "def greet(name):\n    return name\n",
  },
];

describe("tree-sitter grammar smoke test (real web-tree-sitter + real Tier 1 grammars)", () => {
  for (const { language, wasmPath, snippet } of FIXTURES) {
    it(`loads the ${language} grammar and parses a trivial fixture into a non-null tree`, async () => {
      await Parser.init();
      const grammar = await Language.load(wasmPath);
      const parser = new Parser();
      parser.setLanguage(grammar);

      const tree = parser.parse(snippet);

      try {
        expect(tree).not.toBeNull();
        expect(tree!.rootNode.childCount).toBeGreaterThan(0);
        expect(tree!.rootNode.hasError).toBe(false);
      } finally {
        tree?.delete();
        parser.delete();
      }
    });
  }
});
