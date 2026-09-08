// Proves c.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and the
// real tree-sitter-c grammar — before tree-sitter-code-parser.ts (this package's shared dispatch
// class) consumes them. Same "unit test against a real, local, offline WASM grammar" judgment
// call every other `adapters/queries/*.test.ts` file in this directory makes. Per docs/plans/
// plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet with known
// declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (c.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { C_CALLS_QUERY, C_DECLARATIONS_QUERY } from "./c.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "c");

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

describe("c.ts query patterns (real web-tree-sitter + real tree-sitter-c grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-c/tree-sitter-c.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, C_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, C_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures two top-level functions and a struct with a body", () => {
      const tree = parseFixture(parser, "calculator.c");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const functionNames = matches.filter((m) => m["declaration.function.name"] !== undefined).map((m) => m["declaration.function.name"]);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);

      expect(functionNames).toEqual(["helper", "calculate"]);
      expect(classNames).toEqual(["Point"]);
    });

    it("captures the whole function node text, not just the name, for CodeUnit.content", () => {
      const tree = parseFixture(parser, "calculator.c");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const helperMatch = matches.find((m) => m["declaration.function.name"] === "helper");

      expect(helperMatch?.["declaration.function"]).toBe("int helper(int x) {\n    return x * 2;\n}");
    });
  });

  describe("calls", () => {
    it("captures a bare-name call from one declared function to another in the same file", () => {
      const tree = parseFixture(parser, "calculator.c");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["helper"]);
    });
  });
});
