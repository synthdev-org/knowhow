// Proves rust.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real tree-sitter-rust grammar — before tree-sitter-code-parser.ts (this package's shared
// dispatch class) consumes them. Same "unit test against a real, local, offline WASM grammar"
// judgment call every other `adapters/queries/*.test.ts` file in this directory makes. Per
// docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet with known
// declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (rust.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { RUST_CALLS_QUERY, RUST_DECLARATIONS_QUERY } from "./rust.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "rust");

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

describe("rust.ts query patterns (real web-tree-sitter + real tree-sitter-rust grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-rust/tree-sitter-rust.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, RUST_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, RUST_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures a top-level function, distinct from an impl block's own method", () => {
      const tree = parseFixture(parser, "calculator.rs");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const functionNames = matches.filter((m) => m["declaration.function.name"] !== undefined).map((m) => m["declaration.function.name"]);

      expect(functionNames).toEqual(["helper"]);
    });

    it("captures a struct as kind 'class' and a trait as kind 'interface'", () => {
      const tree = parseFixture(parser, "calculator.rs");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);
      const interfaceNames = matches.filter((m) => m["declaration.interface.name"] !== undefined).map((m) => m["declaration.interface.name"]);

      expect(classNames).toEqual(["Calculator"]);
      expect(interfaceNames).toEqual(["Shape"]);
    });

    it("captures each impl-block method with its receiver type name, since impl is a sibling item, not a nested one", () => {
      const tree = parseFixture(parser, "calculator.rs");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const methods = matches
        .filter((m) => m["declaration.name"] !== undefined)
        .map((m) => ({ name: m["declaration.name"], receiver: m["declaration.receiver"] }));

      expect(methods).toEqual([
        { name: "add", receiver: "Calculator" },
        { name: "add_and_double", receiver: "Calculator" },
      ]);
    });
  });

  describe("calls", () => {
    it("captures a field-expression method call (self.add) and a bare function call", () => {
      const tree = parseFixture(parser, "calculator.rs");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["add", "helper"]);
    });
  });
});
