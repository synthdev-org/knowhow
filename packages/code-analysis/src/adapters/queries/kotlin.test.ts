// Proves kotlin.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real `@tree-sitter-grammars/tree-sitter-kotlin` grammar — before tree-sitter-code-parser.ts
// (this package's shared dispatch class) consumes them. Same "unit test against a real, local,
// offline WASM grammar" judgment call every other `adapters/queries/*.test.ts` file in this
// directory makes. Per docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a
// fixture snippet with known declarations/calls -> exact expected captures. No imports section —
// Tier 2 ships no import-statement query (kotlin.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { KOTLIN_CALLS_QUERY, KOTLIN_DECLARATIONS_QUERY } from "./kotlin.js";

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

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, KOTLIN_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, KOTLIN_CALLS_QUERY);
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
  });
});
