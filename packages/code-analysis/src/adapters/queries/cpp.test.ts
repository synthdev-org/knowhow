// Proves cpp.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and the
// real tree-sitter-cpp grammar — before tree-sitter-code-parser.ts (this package's shared
// dispatch class) consumes them. Same "unit test against a real, local, offline WASM grammar"
// judgment call every other `adapters/queries/*.test.ts` file in this directory makes. Per
// docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet with known
// declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (cpp.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { CPP_CALLS_QUERY, CPP_DECLARATIONS_QUERY } from "./cpp.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "cpp");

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

describe("cpp.ts query patterns (real web-tree-sitter + real tree-sitter-cpp grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-cpp/tree-sitter-cpp.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, CPP_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, CPP_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures a free top-level function, distinct from an in-class method (identifier vs field_identifier declarator)", () => {
      const tree = parseFixture(parser, "calculator.cpp");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const functionNames = matches.filter((m) => m["declaration.function.name"] !== undefined).map((m) => m["declaration.function.name"]);

      expect(functionNames).toEqual(["helper"]);
    });

    it("captures a class and a struct, both as kind 'class', plus the class's two in-class methods", () => {
      const tree = parseFixture(parser, "calculator.cpp");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);
      const methodNames = matches.filter((m) => m["declaration.method.name"] !== undefined).map((m) => m["declaration.method.name"]);

      expect(classNames).toEqual(["Calculator", "Point"]);
      expect(methodNames).toEqual(["add", "addAndDouble"]);
    });
  });

  describe("calls", () => {
    it("captures an implicit-this in-class call and a free function call, both as bare identifiers", () => {
      const tree = parseFixture(parser, "calculator.cpp");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["add", "helper"]);
    });
  });
});
