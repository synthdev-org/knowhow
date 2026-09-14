// Proves swift.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real Swift grammar bundled by `tree-sitter-wasms` — before tree-sitter-code-parser.ts (this
// package's shared dispatch class) consumes them. Same "unit test against a real, local, offline
// WASM grammar" judgment call every other `adapters/queries/*.test.ts` file in this directory
// makes. Per docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet
// with known declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (swift.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { SWIFT_CALLS_QUERY, SWIFT_DECLARATIONS_QUERY } from "./swift.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "swift");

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

describe("swift.ts query patterns (real web-tree-sitter + real tree-sitter-wasms-bundled Swift grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-wasms/out/tree-sitter-swift.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, SWIFT_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, SWIFT_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures a top-level function, a class and its methods, a struct (reported as kind class), and a protocol", () => {
      const tree = parseFixture(parser, "Calculator.swift");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const functionNames = matches.filter((m) => m["declaration.function.name"] !== undefined).map((m) => m["declaration.function.name"]);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);
      const methodNames = matches.filter((m) => m["declaration.method.name"] !== undefined).map((m) => m["declaration.method.name"]);
      const interfaceNames = matches.filter((m) => m["declaration.interface.name"] !== undefined).map((m) => m["declaration.interface.name"]);

      expect(functionNames).toEqual(["helper"]);
      // struct Point reports as kind 'class' here (swift.ts's own header comment: this grammar
      // build gives class and struct the identical class_declaration node type — a documented,
      // accepted limitation, not a bug).
      expect(classNames).toEqual(["Calculator", "Point"]);
      expect(methodNames).toEqual(["add", "addAndDouble"]);
      // protocol's own requirement method (`area`) is NOT captured — no callable body to
      // attribute a call to, structurally excluded (swift.ts's own header comment).
      expect(interfaceNames).toEqual(["Shape"]);
    });
  });

  describe("calls", () => {
    it("captures a receiver-less call inside a method and a receiver-less call to a top-level function", () => {
      const tree = parseFixture(parser, "Calculator.swift");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["add", "helper"]);
    });
  });
});
