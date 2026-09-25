// Proves kotlin.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real `@tree-sitter-grammars/tree-sitter-kotlin` grammar — before tree-sitter-code-parser.ts
// (this package's shared dispatch class) consumes them. Same "unit test against a real, local,
// offline WASM grammar" judgment call every other `adapters/queries/*.test.ts` file in this
// directory makes. Per docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a
// fixture snippet with known declarations/calls -> exact expected captures. Imports/qualifier
// coverage added by docs/plans/plan-extend-graph.md Phase 9 (kotlin.ts's own header comment
// explains the promotion) — using small inline sources rather than the shared `Calculator.kt`
// fixture, to avoid perturbing `tree-sitter-code-parser.test.ts`'s own carefully-pinned
// expectations against that file.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { KOTLIN_CALLS_QUERY, KOTLIN_DECLARATIONS_QUERY, KOTLIN_IMPORTS_QUERY } from "./kotlin.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "kotlin");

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

describe("kotlin.ts query patterns (real web-tree-sitter + real @tree-sitter-grammars/tree-sitter-kotlin grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;
  let importsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, KOTLIN_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, KOTLIN_CALLS_QUERY);
    importsQuery = new Query(grammar, KOTLIN_IMPORTS_QUERY);
  });

  describe("declarations", () => {
    it("captures a top-level function, a class and its methods, an interface and its abstract method, and an object and its method", () => {
      const tree = parseFixture(parser, "Calculator.kt");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const functionNames = matches.filter((m) => m["declaration.function.name"] !== undefined).map((m) => m["declaration.function.name"]);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);
      const methodNames = matches.filter((m) => m["declaration.method.name"] !== undefined).map((m) => m["declaration.method.name"]);

      expect(functionNames).toEqual(["helper"]);
      // Class, interface, AND object all report as kind 'class' here (kotlin.ts's own header
      // comment: this grammar has no distinct interface node type — a documented, accepted
      // limitation, not a bug).
      expect(classNames).toEqual(["Calculator", "Shape", "Utils"]);
      expect(methodNames).toEqual(["add", "addAndDouble", "area", "ping"]);
    });
  });

  describe("calls", () => {
    it("captures a receiver-less call inside a method and a receiver-less call to a top-level function", () => {
      const tree = parseFixture(parser, "Calculator.kt");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["add", "helper"]);
    });

    it("captures the qualifier for a qualified call whose receiver is a plain identifier (docs/plans/plan-extend-graph.md Phase 9)", () => {
      const tree = parser.parse(`import com.example.util.Helper\n\nfun run(x: Int): Int {\n    return Helper.transform(x)\n}\n`);
      if (!tree) throw new Error("failed to parse inline fixture");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const qualified = matches.filter((m) => m["call.qualifier"] !== undefined);

      expect(qualified).toEqual([{ call: "Helper.transform(x)", "call.qualifier": "Helper", "call.callee": "transform" }]);
    });
  });

  describe("imports", () => {
    it("captures an ordinary import statement's full dotted path", () => {
      const tree = parseFixture(parser, "Calculator.kt");

      const matches = importsQuery.matches(tree.rootNode).map(captureTextsByName);
      const paths = matches.map((m) => m["import.path"]);

      expect(paths).toEqual(["com.example.util.Helper"]);
    });
  });
});
