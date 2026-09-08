// Proves csharp.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real tree-sitter-c-sharp grammar — before tree-sitter-code-parser.ts (this package's shared
// dispatch class) consumes them. Same "unit test against a real, local, offline WASM grammar"
// judgment call every other `adapters/queries/*.test.ts` file in this directory makes. Per
// docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet with known
// declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (csharp.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { CSHARP_CALLS_QUERY, CSHARP_DECLARATIONS_QUERY } from "./csharp.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "csharp");

function captureTextsByName(match: QueryMatch): Record<string, string> {
  const result: Record<string, string> = {};
  for (const capture of match.captures) {
    result[capture.name] = capture.node.text;
  }
  return result;
}

function parseFixture(parser: Parser, fileName: string): Tree {
  const content = readFileSync(join(FIXTURES_DIR, fileName), "utf8");
  const tree = parser.parse(content);
  if (!tree) {
    throw new Error(`failed to parse fixture ${fileName}`);
  }
  return tree;
}

describe("csharp.ts query patterns (real web-tree-sitter + real tree-sitter-c-sharp grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-c-sharp/tree-sitter-c_sharp.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, CSHARP_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, CSHARP_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures a namespaced class and its methods (namespace itself is not a declaration)", () => {
      const tree = parseFixture(parser, "Calculator.cs");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);
      const methodNames = matches.filter((m) => m["declaration.method.name"] !== undefined).map((m) => m["declaration.method.name"]);

      expect(classNames).toEqual(["Calculator"]);
      expect(methodNames).toEqual(["Add", "AddAndDouble", "Area"]);
    });

    it("captures an interface and its abstract method declaration", () => {
      const tree = parseFixture(parser, "Calculator.cs");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const interfaceNames = matches.filter((m) => m["declaration.interface.name"] !== undefined).map((m) => m["declaration.interface.name"]);

      expect(interfaceNames).toEqual(["IShape"]);
    });
  });

  describe("calls", () => {
    it("captures a receiver-less call and a qualified call's trailing bare method name", () => {
      const tree = parseFixture(parser, "Calculator.cs");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["Add", "DoubleIt"]);
    });
  });
});
