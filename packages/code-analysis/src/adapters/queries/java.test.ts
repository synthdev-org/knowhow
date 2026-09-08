// Proves java.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real tree-sitter-java grammar — before tree-sitter-code-parser.ts (this package's shared
// dispatch class) consumes them. Same "unit test against a real, local, offline WASM grammar"
// judgment call every other `adapters/queries/*.test.ts` file in this directory makes. Per
// docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet with known
// declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (java.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { JAVA_CALLS_QUERY, JAVA_DECLARATIONS_QUERY } from "./java.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "java");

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

describe("java.ts query patterns (real web-tree-sitter + real tree-sitter-java grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-java/tree-sitter-java.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, JAVA_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, JAVA_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures a class and its methods", () => {
      const tree = parseFixture(parser, "Calculator.java");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);

      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);
      expect(classNames).toEqual(["Calculator"]);

      const methodNames = matches.filter((m) => m["declaration.method.name"] !== undefined).map((m) => m["declaration.method.name"]);
      expect(methodNames).toEqual(["add", "addAndDouble", "area"]);
    });

    it("captures an interface and its abstract method declaration", () => {
      const tree = parseFixture(parser, "Calculator.java");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const interfaceNames = matches.filter((m) => m["declaration.interface.name"] !== undefined).map((m) => m["declaration.interface.name"]);

      expect(interfaceNames).toEqual(["Shape"]);
    });

    it("captures the whole method node text, not just the name, for CodeUnit.content", () => {
      const tree = parseFixture(parser, "Calculator.java");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const addMatch = matches.find((m) => m["declaration.method.name"] === "add");

      expect(addMatch?.["declaration.method"]).toBe("public int add(int a, int b) {\n        return a + b;\n    }");
    });
  });

  describe("calls", () => {
    it("captures a receiver-less call and a qualified call's trailing bare method name", () => {
      const tree = parseFixture(parser, "Calculator.java");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["add", "doubleIt"]);
    });
  });
});
